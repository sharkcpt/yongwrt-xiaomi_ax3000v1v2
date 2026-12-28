'use strict';
'require view';
'require form';
'require rpc';
'require poll';
'require ui';
'require uci';

var callAiGuardStatus = rpc.declare({
	object: 'ai_guard',
	method: 'status',
	expect: {}
});

var callTriggerWifi = rpc.declare({
	object: 'ai_guard',
	method: 'trigger_wifi',
	params: [ 'apply' ],
	expect: {}
});

function badge(running, labelOn, labelOff) {
	return E('span', {
		'style': 'display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;font-weight:600;' +
			(running
				? 'background:#e6f4ea;color:#137333;border:1px solid #a8dab5;'
				: 'background:#f1f3f4;color:#5f6368;border:1px solid #dadce0;')
	}, running ? (labelOn || '运行中') : (labelOff || '已关闭'));
}

function stateBadge(state) {
	var map = {
		'IDLE':       ['空闲待命', '#e8f0fe', '#1967d2'],
		'FULL_SPEED': ['满速放行', '#e6f4ea', '#137333'],
		'THROTTLING': ['拥塞压制中', '#fce8e6', '#c5221f'],
		'RECOVERING': ['平滑回升中', '#fef7e0', '#b06000'],
		'CSA_DRAIN':  ['切信道预排空', '#f3e8fd', '#7b1fa2']
	};
	var cfg = map[state] || [state || '初始化', '#f1f3f4', '#5f6368'];
	return E('span', {
		'style': 'display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;font-weight:600;' +
			'background:' + cfg[1] + ';color:' + cfg[2] + ';'
	}, cfg[0]);
}

function fmtMBs(kbps) {
	if (!kbps || kbps <= 0) return '0.0 MB/s';
	return (kbps / 8000.0).toFixed(1) + ' MB/s';
}

function renderStatusGrid(data) {
	var hw = (data && data.hw) || {};
	var ml = (data && data.ml_qosd) || {};
	var pg = (data && data.ping_guard) || {};
	var wf = (data && data.wifi_ai_guard) || {};
	var ap = (data && data.ap_coopd) || {};

	var cardStyle = 'flex:1 1 280px;border:1px solid #d9dee3;border-radius:8px;padding:12px 14px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,0.04);';
	var rowStyle = 'display:flex;justify-content:space-between;margin:5px 0;font-size:13px;';
	var mutedStyle = 'color:#5f6368;';

	/* Hardware Telemetry Strip (IPQ5018 / YT9215S hwmon / NSS 12.5 / QCE / Q6 Watchdog) */
	var pillStyle = 'display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:6px;background:#f8f9fa;border:1px solid #dadce0;font-size:12.5px;';
	var hwStrip = E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:8px;margin:8px 0 12px 0;' }, [
		E('span', { 'style': pillStyle }, [
			E('span', { 'style': mutedStyle }, 'IPQ5018 CPU'),
			E('strong', {}, (hw.cpu_mhz ? (hw.cpu_mhz + ' MHz') : '-') + (hw.cpu_temp_c != null ? (' · ' + hw.cpu_temp_c.toFixed(1) + '°C') : ''))
		]),
		E('span', { 'style': pillStyle }, [
			E('span', { 'style': mutedStyle }, 'YT9215S 交换机温度'),
			E('strong', { 'style': 'color:#0d652d;' }, hw.switch_temp_c != null ? (hw.switch_temp_c.toFixed(1) + '°C') : '读取中')
		]),
		E('span', { 'style': pillStyle }, [
			E('span', { 'style': mutedStyle }, 'NSS 12.5 协处理器'),
			E('strong', { 'style': 'color:#1967d2;' }, (hw.nss_mhz ? (hw.nss_mhz + ' MHz') : '-') +
				(hw.nss_auto_scale === false ? ' [满血锁定]' : (hw.nss_auto_scale === true ? ' [智能调频]' : '')) +
				(hw.ecm_conns != null ? (' · ECM ' + hw.ecm_conns + ' 流') : ''))
		]),
		E('span', { 'style': pillStyle }, [
			E('span', { 'style': mutedStyle }, 'QCE 硬件加密'),
			badge(!!hw.qce_crypto, '已就绪', '未加载')
		]),
		E('span', { 'style': pillStyle }, [
			E('span', { 'style': mutedStyle }, 'Q6 无线防假死看门狗'),
			badge(!!hw.q6_watchdog_running, '守护中', hw.q6_watchdog_disabled ? '已关闭' : '待机')
		])
	]);

	/* Card 1: ml-qosd v2 */
	var cls = ml.classes || {};
	var c1 = E('div', { 'style': cardStyle }, [
		E('div', { 'style': 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;' }, [
			E('strong', { 'style': 'font-size:14px;' }, '1. ml-qosd v2（JA3 + 动态重分类）'),
			badge(ml.running)
		]),
		ml.running ? E('div', {}, [
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '跟踪活跃流 / 疑似代理流'), E('span', {}, String(ml.active_flows || 0) + ' / ' + String(ml.proxy_flows || 0)) ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, 'JA3 解析 / 规则命中'), E('span', {}, String(ml.ja3_parsed || 0) + ' / ' + String(ml.ja3_matched || 0)) ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '滑动窗口动态重分类'), E('strong', { 'style': 'color:#1967d2;' }, String(ml.reclassified || 0) + ' 次') ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '队列分布 (EF/AF41/CS1)'), E('span', {}, String(cls.realtime || 0) + ' / ' + String(cls.interactive || 0) + ' / ' + String(cls.bulk || 0)) ])
		]) : E('div', { 'style': 'font-size:12px;color:#5f6368;padding:8px 0;' }, '未启动。在下方打开「JA3 指纹 + 滑动窗口动态重分类」开关并保存应用即可启用。')
	]);

	/* Card 2: ping-guard v3 (FISTA-MPC + CUSUM) */
	var modeLabel = (pg.ctrl_mode === 'aimd') ? '经典 AIMD' : '6步 FISTA-MPC';
	var targetTag = pg.game_active
		? ('电竞紧护航 ' + (pg.d_max_ms || 4).toFixed(0) + 'ms (' + String(pg.bus_rt_flows || 0) + '条实时流)')
		: ('纯下载满速 ' + (pg.d_max_ms || 15).toFixed(0) + 'ms');
	var c2 = E('div', { 'style': cardStyle }, [
		E('div', { 'style': 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;' }, [
			E('strong', { 'style': 'font-size:14px;' }, '2. ping-guard v3（' + modeLabel + '）'),
			pg.running ? stateBadge(pg.state) : badge(false)
		]),
		pg.running ? E('div', {}, [
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '当前 RTT / 卡尔曼基线'), E('span', {}, (pg.rtt_ms || 0).toFixed(1) + ' ms / ' + (pg.kalman_base_ms || 0).toFixed(1) + ' ms') ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '协同目标 / CUSUM'), E('span', {}, targetTag + ' · ' + (pg.cusum_ms || 0).toFixed(1) + ' ms') ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '当前下行限速上限'), E('strong', { 'style': 'color:#137333;' }, fmtMBs(pg.cur_dl_kbps) + ' (' + Math.round((pg.cur_dl_kbps || 0) / 1000) + ' Mbps)') ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, 'SQM 联动 / 压制·预排空'), E('span', {}, (pg.sqm_linked ? (pg.ingress_qdisc + '/' + pg.egress_qdisc) : '仅监测(未开SQM)') + ' · ' + String(pg.congestion_events || 0) + '/' + String(pg.csa_drains || 0)) ])
		]) : E('div', { 'style': 'font-size:12px;color:#5f6368;padding:8px 0;' }, '未启动。在下方打开「6 步 FISTA-MPC + CUSUM 延迟闭环护航」开关并保存应用即可启用。')
	]);

	/* Card 3: wifi-ai-guard v3 */
	var r2 = wf.radio2g || {};
	var r5 = wf.radio5g || {};
	var lockTags = [];
	if (wf.game_locked) lockTags.push('电竞禁切');
	if (wf.iot_locked_2g) lockTags.push('2.4G白天IoT锁');
	var c3 = E('div', { 'style': cardStyle }, [
		E('div', { 'style': 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;' }, [
			E('strong', { 'style': 'font-size:14px;' }, '3. wifi-ai-guard v3（频谱矩阵 + 协同）'),
			badge(wf.running)
		]),
		wf.running ? E('div', {}, [
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '时段上下文 / 协同锁'), E('strong', { 'style': 'color:#7b1fa2;' }, (wf.context_name || '-') + (lockTags.length ? (' [' + lockTags.join('·') + ']') : '')) ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '2.4G 当前/优选 (繁忙)'), E('span', {}, r2.present ? ('CH ' + r2.cur_ch + ' → CH ' + r2.best_ch + ' (' + (r2.busy_pct || 0).toFixed(0) + '%)') : '未就绪') ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '5G 当前/优选 (繁忙)'), E('span', {}, r5.present ? ('CH ' + r5.cur_ch + ' → CH ' + r5.best_ch + ' (' + (r5.busy_pct || 0).toFixed(0) + '%)') : '未就绪') ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '扫描保护模式 (2G/5G)'), E('span', {}, (r2.scan_mode || '-') + ' / ' + (r5.scan_mode || '-')) ]),
			E('div', { 'style': 'font-size:12px;color:#3c4043;margin-top:6px;line-height:1.4;' },
				(r5.present && r5.last_action ? ('5G：' + r5.last_action) : '') +
				(r2.present && r2.last_action ? (' ｜ 2.4G：' + r2.last_action) : ''))
		]) : E('div', { 'style': 'font-size:12px;color:#5f6368;padding:8px 0;' }, '未启动。在下方打开「频谱重叠矩阵 + 上下文汤普森采样」开关并保存应用即可启用。')
	]);

	/* Card 4: ap-coopd v3 (Multi-AP Potential Game) */
	var peerNames = [];
	if (Array.isArray(ap.peers)) {
		ap.peers.forEach(function(p) {
			peerNames.push((p.host || p.ip) + '(2G:' + p.ch2g + '/5G:' + p.ch5g + ')');
		});
	}
	var c4 = E('div', { 'style': cardStyle }, [
		E('div', { 'style': 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;' }, [
			E('strong', { 'style': 'font-size:14px;' }, '4. ap-coopd v3（多 AP 势博弈协同）'),
			badge(ap.running)
		]),
		ap.running ? E('div', {}, [
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '已发现局域网协同 AP'), E('strong', { 'style': 'color:#1967d2;' }, String(ap.peer_count || 0) + ' 台') ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '组播心跳 (发/收)'), E('span', {}, String(ap.pkts_tx || 0) + ' / ' + String(ap.pkts_rx || 0)) ]),
			E('div', { 'style': rowStyle }, [ E('span', { 'style': mutedStyle }, '802.11v 导流 (下/上)'), E('span', {}, String(ap.steer_down || 0) + ' / ' + String(ap.steer_up || 0)) ]),
			E('div', { 'style': 'font-size:12px;color:#3c4043;margin-top:6px;line-height:1.4;' },
				peerNames.length ? ('协同节点：' + peerNames.join('，')) : (ap.note || '单机待命'))
		]) : E('div', { 'style': 'font-size:12px;color:#5f6368;padding:8px 0;' }, '未启动。在下方打开「多 AP 势博弈协同」开关并保存应用即可启用。')
	]);

	return E('div', {}, [
		hwStrip,
		E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:12px;margin:10px 0 18px 0;' }, [ c1, c2, c3, c4 ])
	]);
}

return view.extend({
	load: function() {
		return Promise.all([
			uci.load('ai_guard'),
			callAiGuardStatus().catch(function() { return {}; })
		]);
	},

	render: function(results) {
		var statusData = results[1] || {};
		var statusContainer = E('div', { 'id': 'ai-guard-status-grid' }, [ renderStatusGrid(statusData) ]);

		poll.add(L.bind(function() {
			return callAiGuardStatus().then(function(res) {
				var el = document.getElementById('ai-guard-status-grid');
				if (el) {
					el.innerHTML = '';
					el.appendChild(renderStatusGrid(res || {}));
				}
			}).catch(function() {});
		}, this), 3);

		var m = new form.Map('ai_guard', 'AI 智能护航中心 v3（RA80V2 NSS-HMPC 四引擎协同版）',
			'四大轻量级原生 C 语言智能引擎通过 1 KB 零拷贝内存总线（/tmp/ai_guard_bus.shm）实时协同：游戏/语音自动触发 4 ms 紧护航与无线禁切、切信道前 300 ms 预排空高通 NSS 硬件队列、2.4G 白天 IoT 防掉线保护、多 AP 局域网组播势博弈自动错开信道。零 Python 依赖，不破坏高通 NSS 12.5 有线/无线硬件转发。');

		/* =========================================================
		 * Module 1: ml-qosd v2 (JA3 + Sliding-Window Reclassification)
		 * ========================================================= */
		var s1 = m.section(form.NamedSection, 'ml_qosd', 'ml_qosd',
			'模块一：JA3 指纹 + 滑动窗口动态重分类（ml-qosd v2）',
			'【解决痛点】解决加密代理 / 长连接中途变身大流量下载或游戏时的误判问题。首包阶段在慢路径提取 TLS ClientHello 的标准 JA3 MD5 指纹识别客户端类型；进入高通 NSS 硬件转发后，持续通过 conntrack 硬件同步计数器按滑动时间窗口统计速率、平均包长与方向不对称度：当浏览器/加密隧道突发满速下载时立即动态降级为 CS1（低优先级），回落为小包交互或游戏流量时自动回升至 EF/AF41，并由 NSS 硬件队列直接调度，全程不打断 NSS 硬件加速。');

		var o = s1.option(form.Flag, 'enabled', '启用 ml-qosd v2 独立开关',
			'解决加密代理/长连接变身下载或游戏的误判。开启后自动启用 conntrack 流量计数并加载轻量 DSCP 映射表；关闭后立即停止进程并清空规则。');
		o.rmempty = false;

		o = s1.option(form.Value, 'lan_iface', '监听局域网桥接接口',
			'默认 br-lan，仅通过 BPF 过滤抓首包 TLS ClientHello，不抓取已进入 NSS 硬件转发的大流量包。');
		o.default = 'br-lan';
		o.depends('enabled', '1');

		o = s1.option(form.Value, 'window_sec', '滑动窗口时长（秒）',
			'用于动态重分类的统计时间窗口（范围 3–16 秒，默认 8 秒）。越小响应越快，越大抗抖动越稳。');
		o.datatype = 'range(3,16)';
		o.default = '8';
		o.depends('enabled', '1');

		o = s1.option(form.Value, 'bulk_mbps', '大流量降级阈值（Mbps）',
			'单条连接（含加密代理长连接）滑动窗口均值超过此速率且包长较大时，动态重分类为 Bulk (CS1)。默认 12 Mbps。');
		o.datatype = 'ufloat';
		o.default = '12';
		o.depends('enabled', '1');

		o = s1.option(form.Value, 'game_pkt_bytes', '小包实时流包长上限（Bytes）',
			'平均包长低于此值且低速率稳定双向通信的流优先识别为 Realtime (EF)。默认 380 Bytes。');
		o.datatype = 'range(120,800)';
		o.default = '380';
		o.depends('enabled', '1');

		/* =========================================================
		 * Module 2: ping-guard v3 (6-Step FISTA-MPC + Kalman + CUSUM)
		 * ========================================================= */
		var s2 = m.section(form.NamedSection, 'ping_guard', 'ping_guard',
			'模块二：6 步 FISTA-MPC + 卡尔曼/CUSUM 延迟闭环护航（ping-guard v3）',
			'【功能说明】平时宽带全速放行（例如跑满 70 MB/s），一旦网络堵车跳 Ping 瞬间压住后台下载。引擎通过 1D 非对称卡尔曼滤波锁定空载基准延迟、Page CUSUM 捕获容量骤降，再由纯 C 6 步预测式连续 MPC（FISTA 求解 < 40 µs，带非对称限幅防锯齿）平滑调度高通 NSS 硬件 SQM（nsstbl）；并与 ml-qosd 共享总线联动，检测到游戏/语音实时流时自动收紧至 4 ms 电竞护航，纯下载时放宽至 15 ms 榨干带宽，切信道前自动配合 300 ms 预排空队列。');

		o = s2.option(form.Flag, 'enabled', '启用 ping-guard 独立开关',
			'平时跑满 70 MB/s，堵车跳 Ping 瞬间压住后台下载。开启后实时 MPC+CUSUM 延迟护航；关闭时自动恢复最大满速带宽。');
		o.rmempty = false;

		o = s2.option(form.ListValue, 'ctrl_mode', '闭环控制算法',
			'推荐使用 6 步 FISTA-MPC 预测控制（降速狠、升速稳、无锯齿波动）；也可随时切回经典 CUSUM-AIMD。');
		o.value('mpc', '6 步 FISTA-MPC 预测闭环（推荐）');
		o.value('aimd', '经典 CUSUM-AIMD 反应式控制');
		o.default = 'mpc';
		o.depends('enabled', '1');

		o = s2.option(form.Value, 'game_dmax_ms', '电竞/实时流延迟上限 d_max（ms）',
			'当 ml-qosd 通过共享总线报告活跃实时流（游戏/语音）时，MPC 自动收紧到此排队延迟目标（默认 4 ms）。');
		o.datatype = 'range(2,20)';
		o.default = '4';
		o.depends('enabled', '1');

		o = s2.option(form.Value, 'bulk_dmax_ms', '纯下载模式延迟上限 d_max（ms）',
			'无活跃游戏/语音流时放宽到此目标，最大化榨干宽带满速（默认 15 ms）。');
		o.datatype = 'range(5,60)';
		o.default = '15';
		o.depends('enabled', '1');

		o = s2.option(form.Flag, 'control_sqm', '联动 NSS 硬件 SQM 动态调速',
			'开启后检测到跳 Ping 自动调用 tc 调整 nsstbl/cake 实时速率；关闭则仅做延迟与拥塞监测不修改限速。');
		o.default = '1';
		o.depends('enabled', '1');

		o = s2.option(form.Value, 'targets', '多目标延迟探测节点',
			'逗号分隔的公网 IP（默认 1.1.1.1,8.8.8.8,9.9.9.9），每轮取最小健康 RTT，防止单一节点波动误触发。');
		o.default = '1.1.1.1,8.8.8.8,9.9.9.9';
		o.depends('enabled', '1');

		o = s2.option(form.Value, 'max_dl_kbps', '满速下行上限（kbps）',
			'无拥塞时放行的最大下载带宽。默认 560000 kbps（约 70 MB/s），请按你的宽带峰值微调。');
		o.datatype = 'range(10000,2000000)';
		o.default = '560000';
		o.depends('enabled', '1');

		o = s2.option(form.Value, 'min_dl_kbps', '拥塞保底下行带宽（kbps）',
			'跳 Ping 压制时允许下探的最低下载带宽（默认 120000 kbps ≈ 15 MB/s），避免压得过死。');
		o.datatype = 'range(5000,1000000)';
		o.default = '120000';
		o.depends('enabled', '1');

		o = s2.option(form.Value, 'max_ul_kbps', '满速上行上限（kbps）',
			'无拥塞时放行的最大上传带宽（默认 200000 kbps = 200 Mbps，千兆对称宽带可按实测调至 950000）。');
		o.datatype = 'range(2000,2000000)';
		o.default = '200000';
		o.depends('enabled', '1');

		o = s2.option(form.Value, 'min_ul_kbps', '拥塞保底上行带宽（kbps）',
			'跳 Ping 压制时允许下探的最低上传带宽（默认 50000 kbps）。');
		o.datatype = 'range(1000,1000000)';
		o.default = '50000';
		o.depends('enabled', '1');

		o = s2.option(form.Value, 'h_thresh', 'CUSUM 拥塞触发阈值（ms）',
			'累计超额延迟达到此值立即压制后台下载（默认 15 ms，越低越敏感，电竞玩家可设为 10–12 ms）。');
		o.datatype = 'range(5,100)';
		o.default = '15';
		o.depends('enabled', '1');

		o = s2.option(form.Value, 'k_slack', 'CUSUM 容忍抖动裕度（ms）',
			'忽略小于此值的正常网络微抖动（默认 4 ms）。');
		o.datatype = 'range(1,30)';
		o.default = '4';
		o.depends('enabled', '1');

		o = s2.option(form.Value, 'interval_ms', '探测间隔（毫秒）',
			'默认 250 ms（每秒 4 次，CPU 占用极低）。');
		o.datatype = 'range(200,2000)';
		o.default = '250';
		o.depends('enabled', '1');

		/* =========================================================
		 * Module 3: wifi-ai-guard v3 (Spectral Overlap + Contextual TS)
		 * ========================================================= */
		var s3 = m.section(form.NamedSection, 'wifi_ai_guard', 'wifi_ai_guard',
			'模块三：频谱重叠矩阵 + 上下文汤普森采样（wifi-ai-guard v3）',
			'【功能说明】解决晚高峰邻居家 Wi-Fi 扎堆干扰，无需逐个信道试错直接选中最干净信道。通过被动扫描邻居 AP 的信道、频宽（20/40/80/160 MHz）与信号强度构建真实 IEEE 802.11 频谱重叠干扰矩阵作为先验，再按「深夜 / 早间 / 午后 / 晚高峰」四个时段上下文运行 Beta-Bernoulli 汤普森采样并结合硬件繁忙度与重传率持续学习；支持下方自由选择 2.4G / 5G 信道寻缝策略，并自动按当前国家码与高通硬件监管域过滤不可用信道，且在游戏/语音活跃或高速传输时自动暂缓切换。');

		o = s3.option(form.Flag, 'enabled', '启用 wifi-ai-guard v3 独立开关',
			'解决晚高峰 Wi-Fi 干扰，不用试错直接选最净信道。开启后持续构建频谱重叠矩阵并按时段上下文汤普森采样。');
		o.rmempty = false;

		o = s3.option(form.Flag, 'auto_switch', '允许自动 CSA 无感切换信道',
			'安全子开关：关闭时仅扫描评估与推荐（可点击顶部按钮手动一键应用）；开启后切信道前自动通过总线通知 ping-guard 预排空 NSS 队列 300 ms，再经 hostapd CSA 无感平滑切换。');
		o.default = '0';
		o.depends('enabled', '1');

		o = s3.option(form.Flag, 'game_guard', '游戏/语音活跃自动禁切（联动 ml-qosd 总线）',
			'硬保护开关：只要 ml-qosd 在共享总线中检测到活跃实时流（哪怕仅 100 kbps），自动禁止切信道，绝不在打游戏/开视频会议中途切道。');
		o.default = '1';
		o.depends('enabled', '1');

		o = s3.option(form.Flag, 'iot_night_only', '2.4G IoT 白天防掉线锁（仅凌晨 03:00–05:00 切道）',
			'防掉线开关：2.4G 在非极端瘫痪（繁忙度 < 85%）时，白天禁止自动切信道，仅在凌晨 03:00–05:00 维护窗切换，防止智能插座/灯具惊掉线。');
		o.default = '1';
		o.depends('enabled', '1');

		o = s3.option(form.ListValue, 'band_mode', '守护频段范围',
			'选择参与频谱重叠评估与优选的无线频段。');
		o.value('3', '2.4 GHz + 5 GHz 双频同时护航（推荐）');
		o.value('2', '仅 5 GHz 频段');
		o.value('1', '仅 2.4 GHz 频段');
		o.default = '3';
		o.depends('enabled', '1');

		o = s3.option(form.ListValue, 'mode_2g', '2.4G 信道寻缝策略',
			'结合当前 20/40MHz 频宽计算邻道频谱重叠矩阵；美国国家码（US）下高通硬件会自动屏蔽 12/13 信道。');
		o.value('smart_11', '智能全信道 1–11（默认推荐：全兼容 + 拥堵自动寻缝）');
		o.value('smart_13', '智能全信道 1–13（含 12/13 信道，适合国行/欧版设备）');
		o.value('classic_1611', '经典三信道（仅 1 / 6 / 11）');
		o.value('eu_15913', '欧洲四信道（仅 1 / 5 / 9 / 13）');
		o.default = 'smart_11';
		o.depends('enabled', '1');

		o = s3.option(form.ListValue, 'mode_5g', '5G 信道寻缝策略',
			'结合当前 80/160MHz 频宽计算子信道重叠矩阵。美国区（US）默认推荐「智能 UNII-4 零雷达（149–177）」，全程 0 秒 DFS 等待且不受气象/航空雷达影响；含 52–64 / 100–144 的策略按高通固件规则自动遵守 DFS 检测。');
		o.value('unii4_zero_dfs', '智能 UNII-4 零雷达（默认推荐：149–177 优先 149–161，0 秒 DFS）');
		o.value('cn_compat_160', '国行全兼容 160MHz 寻缝（仅 36–64，全设备秒搜 + 2401M）');
		o.value('dual_160_mobile', '双 160MHz 手机满速寻缝（36–64 + 100–128，全程 2401M）');
		o.value('dual_160_no_unii2c', '双 160MHz 避雷达寻缝（36–64 + 149–177，避开 100–144）');
		o.value('ultra_compat', '极致兼容模式（仅 149–161，80MHz 含 36–48，绝不碰 165–177 与 DFS）');
		o.value('full_28_unlock', '极端拥堵全解锁（全 28 信道 36–64 / 100–144 / 149–177 自动寻缝）');
		o.default = 'unii4_zero_dfs';
		o.depends('enabled', '1');

		o = s3.option(form.Value, 'eval_interval', '频谱评估周期（秒）',
			'定期被动采样邻近 AP 与硬件信道繁忙度的间隔（默认 300 秒 = 5 分钟）。');
		o.datatype = 'range(60,3600)';
		o.default = '300';
		o.depends('enabled', '1');

		o = s3.option(form.Value, 'switch_cooldown', '最小切信道冷却时间（秒）',
			'防止频繁抖动切换（默认 3600 秒 = 1 小时）。');
		o.datatype = 'range(300,86400)';
		o.default = '3600';
		o.depends('enabled', '1');

		o = s3.option(form.Value, 'min_gain', '触发切换最小净度增益（0.05–0.50）',
			'候选信道综合得分必须超过当前信道此比例才允许自动切换（默认 0.18 即 +18%）。');
		o.datatype = 'range(0.05,0.50)';
		o.default = '0.18';
		o.depends('enabled', '1');

		o = s3.option(form.Value, 'traffic_guard_mbps', '自动切换业务流量保护阈值（Mbps）',
			'当前无线接口实时吞吐超过此值时暂缓自动切信道，避免打断高速下载或在线视频（默认 15 Mbps，设 0 关闭）。');
		o.datatype = 'ufloat';
		o.default = '15';
		o.depends('enabled', '1');

		/* =========================================================
		 * Module 4: ap-coopd v3 (Multi-AP Potential Game + 802.11v)
		 * ========================================================= */
		var s4 = m.section(form.NamedSection, 'ap_coopd', 'ap_coopd',
			'模块四：多 AP 势博弈与 802.11v 协同（ap-coopd v3）',
			'【功能说明】专为多台同固件 AP 组网设计，单机待命时几乎零开销（< 0.05% CPU）。通过局域网 UDP 组播（239.255.160.1:55160）每 30 秒同步各台自家 AP 的信道、频宽、发射功率与繁忙度，按 MAC 优先级执行双频精确势博弈（2.4G 连续频谱重叠核 + 5G 信道块重叠核），将协同干扰惩罚实时写入共享总线驱动 wifi-ai-guard 自动错开信道且绝不乒乓互切；可选开启密集 2.4G 自动降功降噪与 802.11v 温和跨频导流（游戏活跃时自动停导）。');

		o = s4.option(form.Flag, 'enabled', '启用 ap-coopd v3 独立开关',
			'独立开关：开启后自动发现同局域网内的协同 AP 并计算势博弈错峰矩阵；单机使用时自动保持低功耗待命。');
		o.rmempty = false;

		o = s4.option(form.Flag, 'auto_power_2g', '2.4G 密集 AP 自动降噪控功（14 dBm）',
			'可选开关：当同局域网主 AP 的 2.4G 信号强于 -55 dBm（两台靠得很近）时，次要 AP 自动将 2.4G 功率降至 14 dBm 减少同频底噪；关闭或远离时自动恢复。');
		o.default = '0';
		o.depends('enabled', '1');

		o = s4.option(form.Flag, 'steer_11v', '802.11v 温和跨频导流（5G ↔ 2.4G）',
			'可选开关：5G 弱信号（<-76 dBm）且 2.4G 空闲时温和建议下导，2.4G 强信号（>-62 dBm）时建议回拉 5G（不踢人、且游戏/语音活跃时自动暂停导流）。');
		o.default = '0';
		o.depends('enabled', '1');

		o = s4.option(form.Value, 'lan_iface', '局域网协同接口',
			'默认 br-lan，用于发送与接收多 AP 组播心跳。');
		o.default = 'br-lan';
		o.depends('enabled', '1');

		o = s4.option(form.Value, 'mcast_group', '组播协同地址',
			'同一局域网内所有协同 AP 需保持一致（默认 239.255.160.1）。');
		o.datatype = 'ip4addr';
		o.default = '239.255.160.1';
		o.depends('enabled', '1');

		o = s4.option(form.Value, 'mcast_port', '组播协同端口',
			'默认 55160。');
		o.datatype = 'port';
		o.default = '55160';
		o.depends('enabled', '1');

		o = s4.option(form.Value, 'hb_sec', '协同心跳周期（秒）',
			'默认 30 秒同步一次多 AP 射频状态。');
		o.datatype = 'range(10,300)';
		o.default = '30';
		o.depends('enabled', '1');

		/* =========================================================
		 * Module 5: RA80V2 Hardware Chassis Boost (Q6 Watchdog / NSS 1GHz / YT9215S EEE / Fast-RX)
		 * ========================================================= */
		var s5 = m.section(form.NamedSection, 'hw_boost', 'hw_boost',
			'模块五：高通底盘与 YT9215S 交换机硬件潜能开关（RA80V2 专属）',
			'【功能说明】一键释放 IPQ5018 + QCN6122 + YT9215S 硬件自带的隐藏特性：7×24 Q6 无线固件防静默假死自愈看门狗、NSS 协处理器 1.0 GHz 满血锁频、YT9215S 关闭节能以太网消除网口唤醒抖动、以及 ath11k Fast-RX 极速收包模式。底层同时已内置 QCE 硬件加密、802.11s NSS 无线 Mesh 卸载、YT9215S 硬件 LAG 聚合（kmod-bonding）、TC Flower 硬件 ACL 与 devlink 调试工具。');

		o = s5.option(form.Flag, 'q6_watchdog', '启用 Q6 无线固件防静默假死看门狗（NSS 安全增强版，推荐）',
			'适配 IPQ5018 + QCN6122 的专职看门狗（rd03v2-watchdog）：每 30 秒交叉监测 remoteproc、无线接口、网卡收发包（兼容 Fast-RX）与空口 survey 活性；自动联动 wifi-ai-guard 扫描互斥锁，判定假死前先执行 WMI Beacon 与同频点 0 离信道活体探针复核，做到 0 误杀同时确保 Q6 真死机自动恢复。');
		o.rmempty = false;
		o.default = '1';

		o = s5.option(form.Flag, 'nss_clock_max', 'NSS 协处理器锁定 1.0 GHz 满血模式',
			'关闭（默认）：NSS 在 850 MHz ↔ 1000 MHz 间自动智能调频，低温省电；开启：直接锁定 1.0 GHz 最高频，适合重度多设备并发、电竞与高速转发场景。');
		o.rmempty = false;
		o.default = '0';

		o = s5.option(form.Flag, 'switch_eee_off', '关闭 YT9215S 网口节能以太网（EEE 防抖动，推荐）',
			'通过 ethtool 关闭 lan1–lan3 与 wan 的 802.3az 节能休眠，消除空闲唤醒瞬间的 1–2 ms 延迟毛刺与部分网卡偶发降速断流。');
		o.rmempty = false;
		o.default = '1';

		o = s5.option(form.Flag, 'ath11k_fast_rx', '开启 ath11k Fast-RX 极速直通收包（发烧友可选）',
			'向 ath11k debugfs 写入 stats_disable=1，跳过 mac80211 逐包软件统计直接递交网络协议栈以微降无线收包开销；关闭（默认）保留完整逐客户端详细统计。');
		o.rmempty = false;
		o.default = '0';

		return m.render().then(function(mapEl) {
			var statusBox = E('div', { 'class': 'cbi-section', 'style': 'margin-bottom:16px;' }, [
				E('div', { 'style': 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;' }, [
					E('h3', { 'style': 'margin:0;' }, '实时运行状态总览（每 3 秒自动刷新）'),
					E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap;' }, [
						E('button', {
							'class': 'btn cbi-button cbi-button-action',
							'click': ui.createHandlerFn(this, function() {
								return callTriggerWifi(false).then(function(r) {
									ui.addNotification(null, E('p', r && r.ok
										? '已触发 wifi-ai-guard v2 立即执行一次频谱扫描与汤普森评估。'
										: 'wifi-ai-guard 未运行，请先开启下方开关并保存应用。'), 'info');
								});
							})
						}, '立即扫描评估 Wi-Fi 信道'),
						E('button', {
							'class': 'btn cbi-button cbi-button-apply',
							'click': ui.createHandlerFn(this, function() {
								return callTriggerWifi(true).then(function(r) {
									ui.addNotification(null, E('p', r && r.ok
										? '已下发优选信道 CSA 无感切换指令（仅限 US 合规非 DFS 信道）。'
										: 'wifi-ai-guard 未运行，请先开启下方开关并保存应用。'), 'info');
								});
							})
						}, '一键应用最优 Wi-Fi 信道')
					])
				]),
				statusContainer
			]);

			var firstSection = mapEl.querySelector('.cbi-section');
			if (firstSection && firstSection.parentNode)
				firstSection.parentNode.insertBefore(statusBox, firstSection);
			else
				mapEl.appendChild(statusBox);

			return mapEl;
		});
	}
});
