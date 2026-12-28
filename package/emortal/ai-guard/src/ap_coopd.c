/* SPDX-License-Identifier: GPL-2.0-only
 * ap-coopd v3: Multi-AP Exact Potential Game + 2.4G Power Denoising + 802.11v Steering
 * Synchronizes LAN peer APs via UDP multicast (239.255.160.1:55160) and publishes
 * exact potential-game channel penalties into /tmp/ai_guard_bus.shm for wifi-ai-guard v3.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <getopt.h>
#include <math.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "ai_guard_bus.h"

#define AP_COOP_MAGIC     0x41504350U /* "APCP" */
#define AP_COOP_PROTO_VER 3U
#define MAX_PEERS         16
#define CH24_COUNT        13
#define CH5_COUNT         28

static const int k_ch24[CH24_COUNT] = { 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13 };
static const int k_ch5[CH5_COUNT]   = {
	36, 40, 44, 48, 52, 56, 60, 64,
	100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144,
	149, 153, 157, 161, 165, 169, 173, 177
};

struct __attribute__((packed)) ap_coop_pkt {
	uint32_t magic;
	uint16_t version;
	uint16_t flags;
	uint8_t  ap_mac[6];
	uint8_t  bssid_2g[6];
	uint8_t  bssid_5g[6];
	uint8_t  ch_2g;
	uint8_t  bw_2g;
	uint8_t  ch_5g;
	uint8_t  bw_5g;
	int8_t   txp_2g_dbm;
	int8_t   txp_5g_dbm;
	uint16_t cca_2g_pm;
	uint16_t cca_5g_pm;
	uint16_t rt_active;
	char     hostname[16];
};

struct peer_info {
	bool in_use;
	time_t last_seen;
	struct ap_coop_pkt pkt;
	char src_ip[INET_ADDRSTRLEN];
	int rssi_2g_dbm; /* Measured over air via scan dump, or -65 default if LAN-only */
	int rssi_5g_dbm;
};

struct local_radio {
	bool present;
	char iface[IF_NAMESIZE];
	uint8_t bssid[6];
	char bssid_str[20];
	int ch;
	int bw;
	int txp_dbm;
	int cca_pm;
};

static volatile sig_atomic_t g_running = 1;
static struct ai_guard_bus *g_bus = NULL;

/* Config tunables */
static char g_lan_iface[IF_NAMESIZE] = "br-lan";
static char g_mcast_group[32] = "239.255.160.1";
static int  g_mcast_port = 55160;
static int  g_hb_sec = 30;
static bool g_auto_power_2g = false;
static bool g_steer_11v = false;
static char g_status_path[256] = "/var/run/ai-guard/ap-coopd.json";

static uint8_t g_self_mac[6];
static char g_self_host[16] = "AX3000v1";
static struct local_radio g_r24;
static struct local_radio g_r5;
static struct peer_info g_peers[MAX_PEERS];

static bool g_power_reduced_2g = false;
static uint64_t g_pkts_tx = 0;
static uint64_t g_pkts_rx = 0;
static uint64_t g_steer_down_cnt = 0;
static uint64_t g_steer_up_cnt = 0;
static double g_pen_2g[CH24_COUNT];
static double g_pen_5g[CH5_COUNT];
static char g_last_note[128] = "单机待命，监听局域网协同 AP";

static void handle_sig(int sig)
{
	(void)sig;
	g_running = 0;
}

static bool parse_mac(const char *s, uint8_t out[6])
{
	unsigned int b[6];
	if (sscanf(s, "%02x:%02x:%02x:%02x:%02x:%02x",
		   &b[0], &b[1], &b[2], &b[3], &b[4], &b[5]) != 6)
		return false;
	for (int i = 0; i < 6; i++)
		out[i] = (uint8_t)b[i];
	return true;
}

static void fmt_mac(const uint8_t m[6], char out[20])
{
	snprintf(out, 20, "%02x:%02x:%02x:%02x:%02x:%02x",
		 m[0], m[1], m[2], m[3], m[4], m[5]);
}

static void get_self_identity(void)
{
	char host[64] = "AX3000v1";
	if (gethostname(host, sizeof(host) - 1) == 0)
		snprintf(g_self_host, sizeof(g_self_host), "%.15s", host);

	int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
	if (fd >= 0) {
		struct ifreq ifr;
		memset(&ifr, 0, sizeof(ifr));
		snprintf(ifr.ifr_name, sizeof(ifr.ifr_name), "%s", g_lan_iface);
		if (ioctl(fd, SIOCGIFHWADDR, &ifr) == 0)
			memcpy(g_self_mac, ifr.ifr_hwaddr.sa_data, 6);
		close(fd);
	}
}

static void discover_local_radios(void)
{
	memset(&g_r24, 0, sizeof(g_r24));
	memset(&g_r5, 0, sizeof(g_r5));

	FILE *fp = popen("iw dev 2>/dev/null", "r");
	if (!fp)
		return;

	char line[256];
	char cur_if[IF_NAMESIZE] = "";
	uint8_t cur_mac[6] = {0};
	bool is_ap = false;
	int ch = 0, freq = 0, bw = 20, txp = 20;

	while (fgets(line, sizeof(line), fp)) {
		char tok[IF_NAMESIZE];
		char macs[32];
		double dval = 0.0;
		if (sscanf(line, " Interface %15s", tok) == 1) {
			if (cur_if[0] && is_ap && freq > 0) {
				struct local_radio *dst = (freq >= 5000) ? &g_r5 : &g_r24;
				if (!dst->present) {
					dst->present = true;
					snprintf(dst->iface, sizeof(dst->iface), "%s", cur_if);
					memcpy(dst->bssid, cur_mac, 6);
					fmt_mac(cur_mac, dst->bssid_str);
					dst->ch = ch;
					dst->bw = bw;
					dst->txp_dbm = txp;
				}
			}
			snprintf(cur_if, sizeof(cur_if), "%s", tok);
			memset(cur_mac, 0, sizeof(cur_mac));
			is_ap = false;
			ch = freq = 0;
			bw = 20;
			txp = 20;
		} else if (strstr(line, "type AP")) {
			is_ap = true;
		} else if (sscanf(line, " addr %31s", macs) == 1) {
			parse_mac(macs, cur_mac);
		} else if (strstr(line, "channel ")) {
			int c = 0, f = 0, w = 20;
			if (sscanf(line, " channel %d (%d MHz), width: %d MHz", &c, &f, &w) >= 2) {
				ch = c; freq = f; bw = w;
			}
		} else if (sscanf(line, " txpower %lf dBm", &dval) == 1) {
			txp = (int)lround(dval);
		}
	}
	if (cur_if[0] && is_ap && freq > 0) {
		struct local_radio *dst = (freq >= 5000) ? &g_r5 : &g_r24;
		if (!dst->present) {
			dst->present = true;
			snprintf(dst->iface, sizeof(dst->iface), "%s", cur_if);
			memcpy(dst->bssid, cur_mac, 6);
			fmt_mac(cur_mac, dst->bssid_str);
			dst->ch = ch;
			dst->bw = bw;
			dst->txp_dbm = txp;
		}
	}
	pclose(fp);

	/* Quick CCA busy read from survey dump */
	struct local_radio *rs[2] = { &g_r24, &g_r5 };
	for (int k = 0; k < 2; k++) {
		if (!rs[k]->present) continue;
		char cmd[128];
		snprintf(cmd, sizeof(cmd), "iw dev %s survey dump 2>/dev/null", rs[k]->iface);
		FILE *sf = popen(cmd, "r");
		if (!sf) continue;
		bool in_use = false;
		unsigned long long act = 0, busy = 0;
		while (fgets(line, sizeof(line), sf)) {
			if (strstr(line, "frequency:"))
				in_use = (strstr(line, "[in use]") != NULL);
			else if (in_use) {
				unsigned long long v = 0;
				if (sscanf(line, " channel active time: %llu ms", &v) == 1) act = v;
				else if (sscanf(line, " channel busy time: %llu ms", &v) == 1) busy = v;
			}
		}
		pclose(sf);
		if (act > 0)
			rs[k]->cca_pm = (int)((busy * 1000ULL) / act);
	}
}

static void refresh_peer_rssi_from_scan(const struct local_radio *r, bool is_5g)
{
	if (!r->present)
		return;
	char cmd[128];
	snprintf(cmd, sizeof(cmd), "iw dev %s scan dump 2>/dev/null", r->iface);
	FILE *fp = popen(cmd, "r");
	if (!fp)
		return;

	char line[256];
	uint8_t cur_bssid[6] = {0};
	bool has_bssid = false;
	while (fgets(line, sizeof(line), fp)) {
		if (strncmp(line, "BSS ", 4) == 0) {
			has_bssid = parse_mac(line + 4, cur_bssid);
		} else if (has_bssid) {
			double sig = 0.0;
			if (sscanf(line, " signal: %lf dBm", &sig) == 1) {
				for (int i = 0; i < MAX_PEERS; i++) {
					if (!g_peers[i].in_use) continue;
					const uint8_t *target = is_5g ? g_peers[i].pkt.bssid_5g : g_peers[i].pkt.bssid_2g;
					if (memcmp(cur_bssid, target, 6) == 0) {
						if (is_5g) g_peers[i].rssi_5g_dbm = (int)lround(sig);
						else g_peers[i].rssi_2g_dbm = (int)lround(sig);
					}
				}
			}
		}
	}
	pclose(fp);
}

/* 2.4G continuous spectral overlap kernel: max(0, 1 - |ci - cj| / 5) */
static double kernel_2g(int ci, int cj)
{
	double d = fabs((double)(ci - cj));
	return (d >= 5.0) ? 0.0 : (1.0 - d / 5.0);
}

/* 5G channel-block overlap kernel (accounts for 20/40/80/160 MHz spans + primary collision) */
static double kernel_5g(int c_self, int bw_self, int c_peer, int bw_peer)
{
	if (c_peer <= 0)
		return 0.0;
	int h1 = (bw_self >= 160) ? 14 : (bw_self >= 80 ? 6 : (bw_self >= 40 ? 2 : 0));
	int cen1 = c_self;
	if (bw_self >= 160 && c_self >= 149) cen1 = 163;
	else if (bw_self >= 160 && c_self >= 100 && c_self <= 128) cen1 = 114;
	else if (bw_self >= 160 && c_self <= 64) cen1 = 50;
	else if (bw_self >= 80) {
		if (c_self <= 48) cen1 = 42;
		else if (c_self <= 64) cen1 = 58;
		else if (c_self <= 112) cen1 = 106;
		else if (c_self <= 128) cen1 = 122;
		else if (c_self <= 144) cen1 = 138;
		else if (c_self <= 161) cen1 = 155;
		else cen1 = 171;
	}

	int h2 = (bw_peer >= 160) ? 14 : (bw_peer >= 80 ? 6 : (bw_peer >= 40 ? 2 : 0));
	int cen2 = c_peer;
	if (bw_peer >= 160 && c_peer >= 149) cen2 = 163;
	else if (bw_peer >= 160 && c_peer >= 100 && c_peer <= 128) cen2 = 114;
	else if (bw_peer >= 160 && c_peer <= 64) cen2 = 50;
	else if (bw_peer >= 80) {
		if (c_peer <= 48) cen2 = 42;
		else if (c_peer <= 64) cen2 = 58;
		else if (c_peer <= 112) cen2 = 106;
		else if (c_peer <= 128) cen2 = 122;
		else if (c_peer <= 144) cen2 = 138;
		else if (c_peer <= 161) cen2 = 155;
		else cen2 = 171;
	}

	int lo = ((cen1 - h1) > (cen2 - h2)) ? (cen1 - h1) : (cen2 - h2);
	int hi = ((cen1 + h1) < (cen2 + h2)) ? (cen1 + h1) : (cen2 + h2);
	if (lo > hi)
		return 0.0;
	double frac = (double)(hi - lo + 4) / (double)(2 * h1 + 4);
	if (c_self == c_peer)
		frac += 0.5; /* Extra penalty for primary beacon collision */
	return frac;
}

static double rssi_coupling_weight(int rssi_dbm)
{
	/* Map -85..-45 dBm smoothly into [0.25, 1.5] coupling weight */
	double w = (double)(rssi_dbm + 90) / 30.0;
	if (w < 0.25) w = 0.25;
	if (w > 1.50) w = 1.50;
	return w;
}

static void compute_potential_game_and_publish(void)
{
	time_t now = time(NULL);
	int live_peers = 0;
	bool strong_peer_2g_higher_prio = false;

	memset(g_pen_2g, 0, sizeof(g_pen_2g));
	memset(g_pen_5g, 0, sizeof(g_pen_5g));

	for (int p = 0; p < MAX_PEERS; p++) {
		if (!g_peers[p].in_use)
			continue;
		if ((now - g_peers[p].last_seen) > (g_hb_sec * 3 + 15)) {
			g_peers[p].in_use = false;
			continue;
		}
		live_peers++;

		/* Deterministic priority tie-break by MAC: lower MAC is primary AP */
		bool peer_higher_prio = (memcmp(g_peers[p].pkt.ap_mac, g_self_mac, 6) < 0);
		double prio_scale = peer_higher_prio ? 1.15 : 0.85;

		if (g_peers[p].pkt.ch_2g >= 1 && g_peers[p].pkt.ch_2g <= 13) {
			double w2 = rssi_coupling_weight(g_peers[p].rssi_2g_dbm) * prio_scale;
			for (int i = 0; i < CH24_COUNT; i++)
				g_pen_2g[i] += w2 * kernel_2g(k_ch24[i], g_peers[p].pkt.ch_2g);
			if (peer_higher_prio && g_peers[p].rssi_2g_dbm > -55)
				strong_peer_2g_higher_prio = true;
		}

		if (g_peers[p].pkt.ch_5g >= 36) {
			double w5 = rssi_coupling_weight(g_peers[p].rssi_5g_dbm) * prio_scale;
			int self_bw = g_r5.present ? g_r5.bw : 160;
			for (int i = 0; i < CH5_COUNT; i++)
				g_pen_5g[i] += w5 * kernel_5g(k_ch5[i], self_bw,
							      g_peers[p].pkt.ch_5g,
							      g_peers[p].pkt.bw_5g);
		}
	}

	/* Publish exact potential-game penalties to shared bus for wifi-ai-guard v3 */
	if (g_bus) {
		atomic_store(&g_bus->ap_peer_count, (uint32_t)live_peers);
		for (int i = 0; i < CH24_COUNT; i++) {
			uint32_t v = (uint32_t)lround(fmin(5.0, g_pen_2g[i]) * 1000.0);
			atomic_store(&g_bus->coop_pen_2g_x1000[i], v);
		}
		for (int i = 0; i < CH5_COUNT; i++) {
			uint32_t v = (uint32_t)lround(fmin(5.0, g_pen_5g[i]) * 1000.0);
			atomic_store(&g_bus->coop_pen_5g_x1000[i], v);
		}
		atomic_store(&g_bus->ap_coop_hb_ms, ai_bus_now_ms());
	}

	/* 2.4G dense-AP power denoising (only when explicitly enabled & secondary AP hears peer > -55 dBm) */
	if (g_r24.present && g_auto_power_2g) {
		char cmd[160];
		if (strong_peer_2g_higher_prio && !g_power_reduced_2g) {
			snprintf(cmd, sizeof(cmd), "iw dev %s set txpower fixed 1400 >/dev/null 2>&1", g_r24.iface);
			if (system(cmd) == 0)
				g_power_reduced_2g = true;
		} else if (!strong_peer_2g_higher_prio && g_power_reduced_2g) {
			snprintf(cmd, sizeof(cmd), "iw dev %s set txpower auto >/dev/null 2>&1", g_r24.iface);
			if (system(cmd) == 0)
				g_power_reduced_2g = false;
		}
	}

	if (live_peers == 0) {
		snprintf(g_last_note, sizeof(g_last_note), "单机待命（局域网暂未发现其他协同 AP）");
	} else {
		snprintf(g_last_note, sizeof(g_last_note),
			 "已与 %d 台协同 AP 同步势博弈干扰矩阵%s",
			 live_peers, g_power_reduced_2g ? "（2.4G已自动降功至14dBm降噪）" : "");
	}
}

/* Gentle 802.11v BSS Transition Management cross-band steering (disassociation_imminent=false) */
static void run_11v_cross_band_steering(void)
{
	if (!g_steer_11v || !g_r24.present || !g_r5.present)
		return;

	/* Never steer when gaming/VoIP realtime flows are active on shared bus */
	if (g_bus) {
		uint64_t now = ai_bus_now_ms();
		uint64_t hb = atomic_load(&g_bus->ml_qosd_hb_ms);
		if (hb > 0 && now >= hb && (now - hb) <= 5000ULL &&
		    atomic_load(&g_bus->active_rt_flows) > 0)
			return;
	}

	char cmd[320], line[256];

	/* 5G -> 2.4G down-steer for weak 5G clients (RSSI < -76 dBm) when 2.4G CCA < 60% */
	if (g_r24.cca_pm < 600) {
		snprintf(cmd, sizeof(cmd), "iw dev %s station dump 2>/dev/null", g_r5.iface);
		FILE *fp = popen(cmd, "r");
		if (fp) {
			char sta[32] = "";
			while (fgets(line, sizeof(line), fp)) {
				int sig = 0;
				if (sscanf(line, "Station %31s", sta) == 1) {
					/* new station */
				} else if (sta[0] && sscanf(line, " signal avg: %d dBm", &sig) == 1) {
					if (sig < -76 && sig > -110) {
						char ucmd[320];
						snprintf(ucmd, sizeof(ucmd),
							 "ubus call hostapd.%s bss_transition_request "
							 "'{\"addr\":\"%s\",\"disassociation_imminent\":false,"
							 "\"abridged\":true,\"validity_period\":20}' >/dev/null 2>&1",
							 g_r5.iface, sta);
						if (system(ucmd) == 0)
							g_steer_down_cnt++;
					}
					sta[0] = '\0';
				}
			}
			pclose(fp);
		}
	}

	/* 2.4G -> 5G up-steer for strong 2.4G clients (RSSI > -62 dBm) when 5G CCA < 60% */
	if (g_r5.cca_pm < 600) {
		snprintf(cmd, sizeof(cmd), "iw dev %s station dump 2>/dev/null", g_r24.iface);
		FILE *fp = popen(cmd, "r");
		if (fp) {
			char sta[32] = "";
			while (fgets(line, sizeof(line), fp)) {
				int sig = 0;
				if (sscanf(line, "Station %31s", sta) == 1) {
					/* new station */
				} else if (sta[0] && sscanf(line, " signal avg: %d dBm", &sig) == 1) {
					if (sig > -62 && sig < 0) {
						char ucmd[320];
						snprintf(ucmd, sizeof(ucmd),
							 "ubus call hostapd.%s bss_transition_request "
							 "'{\"addr\":\"%s\",\"disassociation_imminent\":false,"
							 "\"abridged\":true,\"validity_period\":20}' >/dev/null 2>&1",
							 g_r24.iface, sta);
						if (system(ucmd) == 0)
							g_steer_up_cnt++;
					}
					sta[0] = '\0';
				}
			}
			pclose(fp);
		}
	}
}

static int open_mcast_socket(void)
{
	int fd = socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
	if (fd < 0)
		return -1;

	int one = 1;
	setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));

	struct sockaddr_in sa;
	memset(&sa, 0, sizeof(sa));
	sa.sin_family = AF_INET;
	sa.sin_port = htons((uint16_t)g_mcast_port);
	sa.sin_addr.s_addr = htonl(INADDR_ANY);
	if (bind(fd, (struct sockaddr *)&sa, sizeof(sa)) < 0) {
		close(fd);
		return -1;
	}

	/* Bind multicast send/join to LAN interface */
	struct ip_mreqn mreq;
	memset(&mreq, 0, sizeof(mreq));
	inet_pton(AF_INET, g_mcast_group, &mreq.imr_multiaddr);
	mreq.imr_ifindex = (int)if_nametoindex(g_lan_iface);
	setsockopt(fd, IPPROTO_IP, IP_ADD_MEMBERSHIP, &mreq, sizeof(mreq));
	setsockopt(fd, IPPROTO_IP, IP_MULTICAST_IF, &mreq, sizeof(mreq));

	unsigned char ttl = 2;
	unsigned char loop = 0;
	setsockopt(fd, IPPROTO_IP, IP_MULTICAST_TTL, &ttl, sizeof(ttl));
	setsockopt(fd, IPPROTO_IP, IP_MULTICAST_LOOP, &loop, sizeof(loop));
	return fd;
}

static void send_heartbeat(int sock)
{
	if (sock < 0)
		return;
	struct ap_coop_pkt pkt;
	memset(&pkt, 0, sizeof(pkt));
	pkt.magic = htonl(AP_COOP_MAGIC);
	pkt.version = htons(AP_COOP_PROTO_VER);
	memcpy(pkt.ap_mac, g_self_mac, 6);
	memcpy(pkt.bssid_2g, g_r24.bssid, 6);
	memcpy(pkt.bssid_5g, g_r5.bssid, 6);
	pkt.ch_2g = (uint8_t)g_r24.ch;
	pkt.bw_2g = (uint8_t)g_r24.bw;
	pkt.ch_5g = (uint8_t)g_r5.ch;
	pkt.bw_5g = (uint8_t)g_r5.bw;
	pkt.txp_2g_dbm = (int8_t)g_r24.txp_dbm;
	pkt.txp_5g_dbm = (int8_t)g_r5.txp_dbm;
	pkt.cca_2g_pm = htons((uint16_t)g_r24.cca_pm);
	pkt.cca_5g_pm = htons((uint16_t)g_r5.cca_pm);
	if (g_bus)
		pkt.rt_active = htons((uint16_t)atomic_load(&g_bus->active_rt_flows));
	snprintf(pkt.hostname, sizeof(pkt.hostname), "%.15s", g_self_host);

	struct sockaddr_in dst;
	memset(&dst, 0, sizeof(dst));
	dst.sin_family = AF_INET;
	dst.sin_port = htons((uint16_t)g_mcast_port);
	inet_pton(AF_INET, g_mcast_group, &dst.sin_addr);

	if (sendto(sock, &pkt, sizeof(pkt), 0, (struct sockaddr *)&dst, sizeof(dst)) > 0)
		g_pkts_tx++;
}

static void handle_rx_packet(const struct ap_coop_pkt *raw, const struct sockaddr_in *from)
{
	if (ntohl(raw->magic) != AP_COOP_MAGIC || ntohs(raw->version) != AP_COOP_PROTO_VER)
		return;
	if (memcmp(raw->ap_mac, g_self_mac, 6) == 0)
		return; /* Ignore self */

	g_pkts_rx++;
	int slot = -1, free_slot = -1;
	for (int i = 0; i < MAX_PEERS; i++) {
		if (g_peers[i].in_use) {
			if (memcmp(g_peers[i].pkt.ap_mac, raw->ap_mac, 6) == 0) {
				slot = i;
				break;
			}
		} else if (free_slot < 0) {
			free_slot = i;
		}
	}
	if (slot < 0) slot = free_slot;
	if (slot < 0) return;

	if (!g_peers[slot].in_use) {
		memset(&g_peers[slot], 0, sizeof(g_peers[slot]));
		g_peers[slot].rssi_2g_dbm = -65;
		g_peers[slot].rssi_5g_dbm = -65;
	}
	g_peers[slot].in_use = true;
	g_peers[slot].last_seen = time(NULL);
	g_peers[slot].pkt = *raw;
	g_peers[slot].pkt.hostname[15] = '\0';
	inet_ntop(AF_INET, &from->sin_addr, g_peers[slot].src_ip, sizeof(g_peers[slot].src_ip));
}

static void write_status_json(void)
{
	int live = 0;
	for (int i = 0; i < MAX_PEERS; i++)
		if (g_peers[i].in_use) live++;

	char self_mac_s[20];
	fmt_mac(g_self_mac, self_mac_s);

	char tmp[280];
	snprintf(tmp, sizeof(tmp), "%s.tmp", g_status_path);
	FILE *fp = fopen(tmp, "w");
	if (!fp)
		return;

	fprintf(fp,
		"{\n"
		"  \"running\": true,\n"
		"  \"version\": \"v3-hmpc\",\n"
		"  \"bus_connected\": %s,\n"
		"  \"timestamp\": %lld,\n"
		"  \"self_host\": \"%s\",\n"
		"  \"self_mac\": \"%s\",\n"
		"  \"mcast_group\": \"%s\",\n"
		"  \"mcast_port\": %d,\n"
		"  \"hb_sec\": %d,\n"
		"  \"auto_power_2g\": %s,\n"
		"  \"power_reduced_2g\": %s,\n"
		"  \"steer_11v\": %s,\n"
		"  \"steer_down\": %llu,\n"
		"  \"steer_up\": %llu,\n"
		"  \"pkts_tx\": %llu,\n"
		"  \"pkts_rx\": %llu,\n"
		"  \"peer_count\": %d,\n"
		"  \"note\": \"%s\",\n"
		"  \"peers\": [\n",
		g_bus ? "true" : "false",
		(long long)time(NULL),
		g_self_host, self_mac_s, g_mcast_group, g_mcast_port, g_hb_sec,
		g_auto_power_2g ? "true" : "false",
		g_power_reduced_2g ? "true" : "false",
		g_steer_11v ? "true" : "false",
		(unsigned long long)g_steer_down_cnt,
		(unsigned long long)g_steer_up_cnt,
		(unsigned long long)g_pkts_tx,
		(unsigned long long)g_pkts_rx,
		live, g_last_note);

	int emitted = 0;
	for (int i = 0; i < MAX_PEERS; i++) {
		if (!g_peers[i].in_use) continue;
		char pmac[20];
		fmt_mac(g_peers[i].pkt.ap_mac, pmac);
		fprintf(fp,
			"    {\"host\":\"%s\",\"ip\":\"%s\",\"mac\":\"%s\","
			"\"ch2g\":%u,\"ch5g\":%u,\"bw5g\":%u,\"rssi2g\":%d,\"rssi5g\":%d}%s\n",
			g_peers[i].pkt.hostname, g_peers[i].src_ip, pmac,
			g_peers[i].pkt.ch_2g, g_peers[i].pkt.ch_5g, g_peers[i].pkt.bw_5g,
			g_peers[i].rssi_2g_dbm, g_peers[i].rssi_5g_dbm,
			(++emitted < live) ? "," : "");
	}
	fprintf(fp, "  ]\n}\n");
	fclose(fp);
	rename(tmp, g_status_path);
}

int main(int argc, char **argv)
{
	int opt;
	while ((opt = getopt(argc, argv, "i:g:p:t:P:V:s:")) != -1) {
		switch (opt) {
		case 'i': snprintf(g_lan_iface, sizeof(g_lan_iface), "%.15s", optarg); break;
		case 'g': snprintf(g_mcast_group, sizeof(g_mcast_group), "%.31s", optarg); break;
		case 'p': g_mcast_port = atoi(optarg); break;
		case 't': g_hb_sec = atoi(optarg); break;
		case 'P': g_auto_power_2g = (atoi(optarg) != 0); break;
		case 'V': g_steer_11v = (atoi(optarg) != 0); break;
		case 's': snprintf(g_status_path, sizeof(g_status_path), "%s", optarg); break;
		default: break;
		}
	}

	if (g_hb_sec < 10) g_hb_sec = 10;
	if (g_mcast_port < 1024 || g_mcast_port > 65535) g_mcast_port = 55160;

	signal(SIGTERM, handle_sig);
	signal(SIGINT, handle_sig);
	signal(SIGPIPE, SIG_IGN);

	mkdir("/var/run/ai-guard", 0755);
	g_bus = ai_guard_bus_open();
	get_self_identity();

	int sock = open_mcast_socket();
	time_t last_tick = 0;

	while (g_running) {
		if (sock >= 0) {
			struct pollfd pfd = { .fd = sock, .events = POLLIN };
			int r = poll(&pfd, 1, 1000);
			if (r > 0 && (pfd.revents & POLLIN)) {
				struct ap_coop_pkt pkt;
				struct sockaddr_in from;
				socklen_t flen = sizeof(from);
				ssize_t n = recvfrom(sock, &pkt, sizeof(pkt), 0,
						     (struct sockaddr *)&from, &flen);
				if (n == (ssize_t)sizeof(pkt))
					handle_rx_packet(&pkt, &from);
			}
		} else {
			sleep(1);
			sock = open_mcast_socket();
		}

		time_t now = time(NULL);
		if (last_tick == 0 || (now - last_tick) >= g_hb_sec) {
			discover_local_radios();
			refresh_peer_rssi_from_scan(&g_r24, false);
			refresh_peer_rssi_from_scan(&g_r5, true);
			send_heartbeat(sock);
			compute_potential_game_and_publish();
			run_11v_cross_band_steering();
			write_status_json();
			last_tick = now;
		} else if (g_bus) {
			atomic_store(&g_bus->ap_coop_hb_ms, ai_bus_now_ms());
		}
	}

	/* Restore 2.4G TX power on clean shutdown */
	if (g_power_reduced_2g && g_r24.present) {
		char cmd[160];
		snprintf(cmd, sizeof(cmd), "iw dev %s set txpower auto >/dev/null 2>&1", g_r24.iface);
		int rc = system(cmd);
		(void)rc;
	}
	if (g_bus) {
		atomic_store(&g_bus->ap_peer_count, 0);
		for (int i = 0; i < CH24_COUNT; i++) atomic_store(&g_bus->coop_pen_2g_x1000[i], 0);
		for (int i = 0; i < CH5_COUNT; i++)  atomic_store(&g_bus->coop_pen_5g_x1000[i], 0);
		atomic_store(&g_bus->ap_coop_hb_ms, 0);
		ai_guard_bus_close(g_bus);
	}
	if (sock >= 0) close(sock);
	unlink(g_status_path);
	return 0;
}
