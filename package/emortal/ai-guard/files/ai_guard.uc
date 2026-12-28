'use strict';

import { readfile, glob, access } from 'fs';

function read_json_file(path) {
	let raw = readfile(path);
	if (!raw)
		return { running: false };
	try {
		return json(raw);
	} catch (e) {
		return { running: false };
	}
}

function read_int(path) {
	let s = readfile(path);
	if (s == null)
		return null;
	s = trim(s);
	if (!length(s))
		return null;
	return int(s);
}

function read_hw_telemetry() {
	let cpu_khz = read_int('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq');
	let cpu_temp_mc = read_int('/sys/class/thermal/thermal_zone0/temp');
	let nss_hz = read_int('/proc/sys/dev/nss/clock/current_freq');
	let nss_auto = read_int('/proc/sys/dev/nss/clock/auto_scale');
	let ecm_conns = read_int('/sys/kernel/debug/ecm/ecm_db/connection_count_simple');

	let switch_temp_c = null;
	let hwmons = glob('/sys/class/hwmon/hwmon*') || [];
	for (let h in hwmons) {
		let nm = trim(readfile(h + '/name') || '');
		if (nm == 'yt921x') {
			let mc = read_int(h + '/temp1_input');
			if (mc != null)
				switch_temp_c = mc / 1000.0;
			break;
		}
	}

	let crypto_raw = readfile('/proc/crypto') || '';
	let qce_ready = (index(crypto_raw, 'qce') >= 0);

	let wd_disabled = (access('/etc/rd03v2-watchdog.disable') != null);
	let wd_running = false;
	if (!wd_disabled) {
		let rc = system(['pgrep', '-f', '/usr/sbin/rd03v2-watchdog']);
		wd_running = (rc == 0);
	}

	return {
		cpu_mhz: (cpu_khz != null) ? int(cpu_khz / 1000) : null,
		cpu_temp_c: (cpu_temp_mc != null) ? (cpu_temp_mc / 1000.0) : null,
		switch_temp_c: switch_temp_c,
		nss_mhz: (nss_hz != null) ? int(nss_hz / 1000000) : null,
		nss_auto_scale: (nss_auto != null) ? (nss_auto != 0) : null,
		ecm_conns: ecm_conns,
		qce_crypto: qce_ready,
		q6_watchdog_running: wd_running,
		q6_watchdog_disabled: wd_disabled
	};
}

return {
	ai_guard: {
		status: {
			call: function() {
				return {
					hw: read_hw_telemetry(),
					ml_qosd: read_json_file('/var/run/ai-guard/ml-qosd.json'),
					ping_guard: read_json_file('/var/run/ai-guard/ping-guard.json'),
					wifi_ai_guard: read_json_file('/var/run/ai-guard/wifi-ai-guard.json'),
					ap_coopd: read_json_file('/var/run/ai-guard/ap-coopd.json')
				};
			}
		},
		trigger_wifi: {
			args: { apply: true },
			call: function(req) {
				let sig = (req.args && req.args.apply) ? '-USR2' : '-USR1';
				let rc = system(['killall', sig, 'wifi-ai-guard']);
				return { ok: (rc == 0), signal: sig };
			}
		}
	}
};
