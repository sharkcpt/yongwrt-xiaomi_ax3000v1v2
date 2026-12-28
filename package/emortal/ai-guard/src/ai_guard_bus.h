/* SPDX-License-Identifier: GPL-2.0-only
 * Zero-copy RAM shared memory bus (/tmp/ai_guard_bus.shm on tmpfs)
 * Coordinates ml-qosd v3, ping-guard v3 (FISTA-MPC), and wifi-ai-guard v3.
 */
#ifndef AI_GUARD_BUS_H
#define AI_GUARD_BUS_H

#include <fcntl.h>
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#define AI_GUARD_BUS_PATH   "/tmp/ai_guard_bus.shm"
#define AI_GUARD_BUS_MAGIC  0x41494733U /* "AIG3" */
#define AI_GUARD_BUS_VER    4U
#define AI_BUS_CH24_MAX     13
#define AI_BUS_CH5_MAX      28

enum ai_csa_phase {
	AI_CSA_IDLE       = 0,
	AI_CSA_PRE_DRAIN  = 1, /* wifi-ai-guard -> ping-guard: drain NSS queue for 300ms */
	AI_CSA_SWITCHING  = 2, /* hostapd switch_chan in progress */
	AI_CSA_POST_RESET = 3  /* wifi-ai-guard -> ping-guard: hot-reset KF variance & restore */
};

struct ai_guard_bus {
	_Atomic uint32_t magic;
	_Atomic uint32_t version;

	/* Heartbeats (CLOCK_MONOTONIC ms) */
	_Atomic uint64_t ml_qosd_hb_ms;
	_Atomic uint64_t ping_guard_hb_ms;
	_Atomic uint64_t wifi_guard_hb_ms;

	/* Published by ml-qosd v3 */
	_Atomic uint32_t active_rt_flows;     /* Active EF (gaming/VoIP/realtime) flows */
	_Atomic uint32_t rt_bandwidth_kbps;   /* Aggregate realtime flow bandwidth (kbps) */
	_Atomic uint32_t active_bulk_flows;   /* Active CS1 (bulk/download) flows */

	/* Published by ping-guard v3 (FISTA-MPC) */
	_Atomic uint32_t wan_est_cap_kbps;    /* KF/CUSUM estimated WAN capacity (kbps) */
	_Atomic uint32_t wan_cmd_dl_kbps;     /* Current NSS ingress shaper cap (kbps) */
	_Atomic uint32_t wan_cmd_ul_kbps;     /* Current NSS egress shaper cap (kbps) */
	_Atomic uint32_t d_max_target_ms_x10; /* Active delay ceiling * 10 (e.g. 40 = 4.0ms) */

	/* Published by wifi-ai-guard v3 */
	_Atomic uint32_t csa_phase;           /* enum ai_csa_phase */
	_Atomic uint32_t csa_band;            /* 0 = 2.4G, 1 = 5G */
	_Atomic uint32_t csa_target_ch;
	_Atomic uint32_t iot_lock_2g;         /* 1 = daytime 2.4G IoT protection active */
	_Atomic uint32_t csa_drain_count;     /* Total coordinated Pre-CSA drains */

	/* Published by ap-coopd v3 (Multi-AP Exact Potential Game) */
	_Atomic uint64_t ap_coop_hb_ms;       /* Heartbeat (CLOCK_MONOTONIC ms) */
	_Atomic uint32_t ap_peer_count;       /* Number of live peer APs on LAN */
	_Atomic uint32_t coop_pen_2g_x1000[AI_BUS_CH24_MAX]; /* Penalty * 1000 for 2.4G ch 1..13 */
	_Atomic uint32_t coop_pen_5g_x1000[AI_BUS_CH5_MAX];  /* Penalty * 1000 for 5G 28 channels */
};

static inline uint64_t ai_bus_now_ms(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000ULL);
}

static inline struct ai_guard_bus *ai_guard_bus_open(void)
{
	int fd = open(AI_GUARD_BUS_PATH, O_CREAT | O_RDWR | O_CLOEXEC, 0644);
	if (fd < 0)
		return NULL;
	if (ftruncate(fd, (off_t)sizeof(struct ai_guard_bus)) != 0) {
		close(fd);
		return NULL;
	}
	void *p = mmap(NULL, sizeof(struct ai_guard_bus), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	close(fd);
	if (p == MAP_FAILED)
		return NULL;

	struct ai_guard_bus *bus = (struct ai_guard_bus *)p;
	uint32_t m = atomic_load(&bus->magic);
	uint32_t v = atomic_load(&bus->version);
	if (m != AI_GUARD_BUS_MAGIC || v != AI_GUARD_BUS_VER) {
		memset(bus, 0, sizeof(*bus));
		atomic_store(&bus->version, AI_GUARD_BUS_VER);
		atomic_store(&bus->magic, AI_GUARD_BUS_MAGIC);
	}
	return bus;
}

static inline void ai_guard_bus_close(struct ai_guard_bus *bus)
{
	if (bus)
		munmap(bus, sizeof(*bus));
}

#endif /* AI_GUARD_BUS_H */
