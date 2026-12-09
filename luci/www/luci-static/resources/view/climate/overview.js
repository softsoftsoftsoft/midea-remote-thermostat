'use strict';
'require view';
'require fs';
'require ui';
'require poll';

var STATUS_PATH = '/tmp/climate_status.json';
var CONFIG_PATH = '/opt/climate/config.json';
var LOG_DIR = '/opt/climate/logs/';

var COLOR_HOT = '#d43f3a';
var COLOR_COLD = '#3d7dbf';
var COLOR_WARN = '#d98324';
var COLOR_TEMP = '#e07800';
var COLOR_SET = '#3d7dbf';
var COLOR_TARGET = '#2f9e44';
var COLOR_INDOOR = '#8a63d2';
var COLOR_ON = '#2f9e44';
var COLOR_OFF = '#d43f3a';

var SAFE_INTERVAL = 300;
var HOUR = 3600 * 1000;
var VIEW_W = 960, VIEW_H = 250, PAD_L = 46, PAD_R = 14, PAD_T = 12, PAD_B = 34;

function readJson(path) {
	return L.resolveDefault(fs.read(path), '').then(function(s) {
		if (!s)
			return {};
		try {
			return JSON.parse(s);
		} catch (e) {
			return {};
		}
	});
}

function fmt(value, digits, suffix) {
	if (value === null || value === undefined || value === '')
		return '—';
	var n = Number(value);
	if (isNaN(n))
		return String(value);
	return n.toFixed(digits === undefined ? 1 : digits) + (suffix || '');
}

function pad(n) { return (n < 10 ? '0' : '') + n; }
function dateKey(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function clock(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }

function parseTs(ts) {
	var m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)$/.exec(String(ts || ''));
	if (!m)
		return NaN;
	return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

function toInput(ms) { var d = new Date(ms); return dateKey(d) + 'T' + clock(d); }
function fromInput(value) { var t = Date.parse(value); return isNaN(t) ? NaN : t; }

function loadSeries(start, end) {
	var days = [];
	var cursor = new Date(start);
	cursor.setHours(0, 0, 0, 0);
	while (cursor.getTime() <= end) {
		days.push(dateKey(cursor));
		cursor.setDate(cursor.getDate() + 1);
	}

	return Promise.all(days.map(function(key) {
		return L.resolveDefault(fs.read(LOG_DIR + key + '.jsonl'), '');
	})).then(function(chunks) {
		var pts = [];
		chunks.forEach(function(text) {
			text.split('\n').forEach(function(line) {
				line = line.trim();
				if (!line)
					return;
				var r;
				try {
					r = JSON.parse(line);
				} catch (e) {
					return;
				}
				var ms = parseTs(r.ts);
				if (isNaN(ms) || ms < start || ms > end)
					return;
				/* samples the daemon rejected as implausible are not plotted */
				if (r.rej === true)
					return;
				if (typeof r.t !== 'number')
					return;
				pts.push({
					ms: ms,
					ts: r.ts,
					t: r.t,
					sp: typeof r.sp === 'number' ? r.sp : null,
					p: r.p === true ? true : (r.p === false ? false : null),
					tgt: typeof r.tgt === 'number' ? r.tgt : null,
					ind: typeof r.ind === 'number' ? r.ind : null
				});
			});
		});
		pts.sort(function(a, b) { return a.ms - b.ms; });

		var step = Math.ceil(pts.length / 700);
		if (step > 1)
			pts = pts.filter(function(_, i) { return i % step === 0 || i === pts.length - 1; });
		return pts;
	});
}

function medianGap(points) {
	var deltas = [];
	for (var i = 1; i < points.length; i++)
		deltas.push(points[i].ms - points[i - 1].ms);
	if (!deltas.length)
		return 15 * 60 * 1000;
	deltas.sort(function(a, b) { return a - b; });
	return deltas[Math.floor(deltas.length / 2)];
}

/* On/off state changes and the shut-down stretches between them. */
function powerMarks(points) {
	var marks = [];
	var prev = null;
	points.forEach(function(p, i) {
		if (p.p === null)
			return;
		if (prev !== null && p.p !== prev)
			marks.push({ ms: (points[i - 1].ms + p.ms) / 2, on: p.p, ts: p.ts });
		prev = p.p;
	});

	var bands = [];
	var openAt = (points.length && points[0].p === false) ? points[0].ms : null;
	marks.forEach(function(m) {
		if (!m.on) {
			openAt = m.ms;
		} else if (openAt !== null) {
			bands.push([openAt, m.ms]);
			openAt = null;
		}
	});
	if (openAt !== null && points.length)
		bands.push([openAt, points[points.length - 1].ms]);

	return { marks: marks, bands: bands };
}

function tickLabel(ms, span) {
	var d = new Date(ms);
	if (span <= 26 * HOUR)
		return clock(d);
	return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + clock(d);
}

/* LuCI's E() builds HTML elements, and an <svg> created that way stays an
   HTMLUnknownElement -- nothing inside it ever paints. So the chart is built as
   a string and handed to innerHTML, which makes the browser parse it in the SVG
   namespace. */
function chartHtml(points, span) {
	if (!points || points.length < 2)
		return '<p style="color:#888;margin:8px 0">' + _('这个区间内没有足够的数据。') + '</p>';

	var start = span.start, end = span.end;
	var width = Math.max(1, end - start);
	var gapMs = Math.max(10 * 60 * 1000, medianGap(points) * 3);

	function x(ms) { return PAD_L + (VIEW_W - PAD_L - PAD_R) * (ms - start) / width; }

	var pm = powerMarks(points);
	var temps = points.map(function(p) { return p.t; });
	var known = temps.slice();
	points.forEach(function(p) {
		if (typeof p.tgt === 'number')
			known.push(p.tgt);
		if (typeof p.ind === 'number')
			known.push(p.ind);
		if (p.p === true && typeof p.sp === 'number')
			known.push(p.sp);
	});

	/* Integer ticks only: a thermostat axis reading 29.9 looks like a measurement,
	   not a scale. Pick a whole-degree step that keeps roughly 4-10 lines. */
	var dataMin = Math.min.apply(null, known);
	var dataMax = Math.max.apply(null, known);
	var tickLo = Math.floor(dataMin);
	var tickHi = Math.ceil(dataMax);
	if (tickHi - tickLo < 2) { tickLo -= 1; tickHi += 1; }
	var tickStep = (tickHi - tickLo) <= 9 ? 1 : ((tickHi - tickLo) <= 20 ? 2 : 5);
	tickLo = Math.floor(tickLo / tickStep) * tickStep;
	if ((tickHi - tickLo) % tickStep)
		tickHi = tickLo + Math.ceil((tickHi - tickLo) / tickStep) * tickStep;
	/* keep the curve off the frame when a sample sits exactly on a tick */
	if (dataMax >= tickHi) tickHi += tickStep;
	if (dataMin <= tickLo) tickLo -= tickStep;

	var lo = tickLo;
	var hi = tickHi;

	function y(v) {
		return PAD_T + (VIEW_H - PAD_T - PAD_B) * (1 - (v - lo) / (hi - lo));
	}

	var out = [];
	out.push('<svg viewBox="0 0 ' + VIEW_W + ' ' + VIEW_H + '" ' +
		'style="width:100%;height:auto;display:block" ' +
		'xmlns="http://www.w3.org/2000/svg" font-family="sans-serif">');

	for (var gv = tickLo; gv <= tickHi + 1e-9; gv += tickStep) {
		var gy = y(gv).toFixed(1);
		out.push('<line x1="' + PAD_L + '" y1="' + gy + '" x2="' + (VIEW_W - PAD_R) +
			'" y2="' + gy + '" stroke="#f0f0f0" stroke-width="1"/>');
		out.push('<text x="' + (PAD_L - 8) + '" y="' + (Number(gy) + 4).toFixed(1) +
			'" text-anchor="end" font-size="10" fill="#9a9a9a">' + gv + '</text>');
	}



	function polyline(getter, stroke, lineWidth, dash) {
		var d = '', started = false, lastMs = null;
		for (var i = 0; i < points.length; i++) {
			var v = getter(points[i]);
			if (v === null || v === undefined) { started = false; continue; }
			if (lastMs !== null && points[i].ms - lastMs > gapMs)
				started = false;
			d += (started ? 'L' : 'M') + x(points[i].ms).toFixed(1) + ',' + y(v).toFixed(1) + ' ';
			started = true;
			lastMs = points[i].ms;
		}
		if (d)
			out.push('<path d="' + d + '" fill="none" stroke="' + stroke +
				'" stroke-width="' + lineWidth + '"' + (dash ? ' stroke-dasharray="' + dash + '"' : '') +
				' stroke-linejoin="round" stroke-linecap="round"/>');
	}

	polyline(function(p) { return (typeof p.tgt === 'number') ? p.tgt : null; },
		COLOR_TARGET, 1, '6 5');
	polyline(function(p) { return (p.p === true && typeof p.sp === 'number') ? p.sp : null; },
		COLOR_SET, 1.2, '4 3');
	polyline(function(p) { return (typeof p.ind === 'number') ? p.ind : null; },
		COLOR_INDOOR, 1.6, null);
	polyline(function(p) { return p.t; }, COLOR_TEMP, 2, null);

	/* A veil over the shut-down stretches, painted on top so the curves inside
	   them fade too. It spans exactly from switch-off mark to switch-on mark. */
	pm.bands.forEach(function(b) {
		var x0 = x(b[0]), x1 = x(b[1]);
		out.push('<rect x="' + x0.toFixed(1) + '" y="' + PAD_T +
			'" width="' + Math.max(1, x1 - x0).toFixed(1) +
			'" height="' + (VIEW_H - PAD_T - PAD_B) + '" fill="#bdbdbd" fill-opacity="0.7"/>');
	});

	/* only these lines are deliberately heavy */
	pm.marks.forEach(function(m) {
		var px = x(m.ms).toFixed(1);
		out.push('<line x1="' + px + '" y1="' + PAD_T + '" x2="' + px +
			'" y2="' + (VIEW_H - PAD_B) + '" stroke="' + (m.on ? COLOR_ON : COLOR_OFF) +
			'" stroke-width="3.5" stroke-linecap="round"/>');
	});

	/* A single axis row: the on/off times are part of the scale, drawn in their
	   own colour, and a plain tick is dropped when it would collide with one. */
	/* Every on/off time is an event and always gets a label; only the plain
	   ticks are allowed to step aside. If two events land very close together
	   the later label is nudged up half a line rather than dropped. */
	var kept = pm.marks.map(function(m) {
		return { px: x(m.ms), text: tickLabel(m.ms, width), mark: true,
			color: m.on ? COLOR_ON : COLOR_OFF, weight: 600 };
	});
	for (var k2 = 0; k2 <= 4; k2++) {
		var tickMs = start + width * k2 / 4;
		var tpx = x(tickMs);
		if (kept.some(function(k) { return Math.abs(k.px - tpx) < 42; }))
			continue;
		kept.push({ px: tpx, text: tickLabel(tickMs, width), mark: false,
			color: '#9a9a9a', weight: 400 });
	}
	kept.sort(function(a, b) { return a.px - b.px; });
	var prevMarkPx = -9999;
	kept.forEach(function(l) {
		var dy = 0;
		if (l.mark && Math.abs(l.px - prevMarkPx) < 36)
			dy = -13;
		if (l.mark)
			prevMarkPx = l.px;
		/* keep the first/last label inside the viewBox instead of clipping it */
		var ax = l.px, anchor = 'middle';
		if (ax < PAD_L + 20) { ax = PAD_L; anchor = 'start'; }
		if (ax > VIEW_W - PAD_R - 20) { ax = VIEW_W - PAD_R; anchor = 'end'; }
		out.push('<text x="' + ax.toFixed(1) + '" y="' + (VIEW_H - 8 + dy) +
			'" text-anchor="' + anchor + '" font-size="11" font-weight="' + l.weight +
			'" fill="' + l.color + '">' + l.text + '</text>');
	});

	var last = points[points.length - 1];
	out.push('<circle cx="' + x(last.ms).toFixed(1) + '" cy="' + y(last.t).toFixed(1) +
		'" r="3" fill="' + COLOR_TEMP + '" stroke="#fff" stroke-width="1"/>');

	out.push('</svg>');
	return out.join('');
}

function legend() {
	function line(style, text) {
		return E('span', { style: 'margin-right:16px;white-space:nowrap;font-size:13px;color:#555' }, [
			E('span', { style: 'display:inline-block;width:20px;height:0;vertical-align:middle;' + style }),
			' ' + text
		]);
	}
	function bar(color, text) {
		return E('span', { style: 'margin-right:16px;white-space:nowrap;font-size:13px;color:#555' }, [
			E('span', {
				style: 'display:inline-block;width:4px;height:12px;vertical-align:middle;background:' + color
			}),
			' ' + text
		]);
	}
	function block(bg, text) {
		return E('span', { style: 'margin-right:16px;white-space:nowrap;font-size:13px;color:#555' }, [
			E('span', {
				style: 'display:inline-block;width:14px;height:12px;vertical-align:middle;' +
					'background:' + bg + ';border:1px solid #dcdcdc'
			}),
			' ' + text
		]);
	}
	return E('div', { style: 'margin:2px 0 8px;line-height:1.9' }, [
		line('border-top:2px solid ' + COLOR_TEMP, _('远端室温')),
		line('border-top:2px solid ' + COLOR_INDOOR, _('空调回风温度')),
		line('border-top:1px dashed ' + COLOR_SET, _('空调设定温度')),
		line('border-top:1px dashed ' + COLOR_TARGET, _('目标温度')),
		bar(COLOR_ON, _('开机')),
		bar(COLOR_OFF, _('关机')),
		block('#dddddd', _('关机时段'))
	]);
}

function tile(label, id) {
	return E('div', {
		style: 'flex:1 1 150px;min-width:150px;padding:12px 14px;border-radius:8px;' +
			'background:#f7f7f7;border:1px solid #e3e3e3'
	}, [
		E('div', { style: 'font-size:12px;color:#666' }, [ label ]),
		E('div', { id: id, style: 'font-size:24px;font-weight:600;margin-top:2px;color:#222' }, [ '—' ])
	]);
}

function tempColor(status) {
	if (typeof status.sensor_c !== 'number' || typeof status.target !== 'number')
		return '#222';
	if (status.sensor_c > status.target + 0.05)
		return COLOR_HOT;
	if (status.sensor_c < status.target - 0.05)
		return COLOR_COLD;
	return '#222';
}

return view.extend({
	load: function() {
		return Promise.all([readJson(STATUS_PATH), readJson(CONFIG_PATH)]);
	},

	render: function(data) {
		var status = data[0] || {};
		var config = data[1] || {};
		var control = config.control || {};

		var now = Date.now();
		var range = { start: now - 24 * HOUR, end: now };
		var live = true;          /* preset windows follow the clock */
		var duration = 24 * HOUR;
		var lastSvg = '';
		var current = { points: [], span: { start: 0, end: 1 } };

		var chartBox = E('div', {
			id: 'climate-chart',
			style: 'position:relative;user-select:none'
		}, [ E('p', { style: 'color:#888;margin:8px 0' }, [ _('加载中…') ]) ]);


		var tip = E('div', {
			style: 'position:absolute;pointer-events:none;display:none;z-index:10;' +
				'background:rgba(30,30,30,0.88);color:#fff;font-size:12px;line-height:1.55;' +
				'padding:6px 9px;border-radius:5px;white-space:nowrap;' +
				'box-shadow:0 2px 8px rgba(0,0,0,0.25)'
		}, ['']);
		chartBox.appendChild(tip);

		var cursorLine = E('div', {
			style: 'position:absolute;display:none;top:0;bottom:0;width:1px;' +
				'background:rgba(80,80,80,0.35);pointer-events:none;z-index:9'
		}, ['']);
		chartBox.appendChild(cursorLine);

		function nearest(ms) {
			var pts = current.points;
			if (!pts.length)
				return null;
			var lo = 0, hi = pts.length - 1;
			while (hi - lo > 1) {
				var mid = (lo + hi) >> 1;
				if (pts[mid].ms < ms) lo = mid; else hi = mid;
			}
			return (Math.abs(pts[lo].ms - ms) <= Math.abs(pts[hi].ms - ms)) ? pts[lo] : pts[hi];
		}

		chartBox.addEventListener('mousemove', function(ev) {
			var rect = chartBox.getBoundingClientRect();
			if (!rect.width || !current.points.length)
				return;
			var px = ev.clientX - rect.left;
			var vb = px * VIEW_W / rect.width;
			var plotW = VIEW_W - PAD_L - PAD_R;
			if (vb < PAD_L || vb > PAD_L + plotW) {
				tip.style.display = 'none';
				cursorLine.style.display = 'none';
				return;
			}
			var span = current.span;
			var ms = span.start + (vb - PAD_L) / plotW * (span.end - span.start);
			var p = nearest(ms);
			if (!p)
				return;

			var when = new Date(p.ms);
			var lines = [
				'<b>' + dateKey(when) + ' ' + clock(when) + '</b>',
				_('室温') + ' ' + p.t.toFixed(2) + ' °C'
			];
			if (typeof p.ind === 'number')
				lines.push(_('回风') + ' ' + p.ind.toFixed(1) + ' °C');
			if (p.p === true && typeof p.sp === 'number')
				lines.push(_('设定') + ' ' + p.sp.toFixed(1) + ' °C');
			if (typeof p.tgt === 'number')
				lines.push(_('目标') + ' ' + p.tgt.toFixed(1) + ' °C');
			lines.push(p.p === true ? _('空调运行') : (p.p === false ? _('空调关闭') : _('状态未知')));

			tip.innerHTML = lines.join('<br>');
			tip.style.display = 'block';

			var cx = p.ms === span.start ? PAD_L :
				PAD_L + (p.ms - span.start) / (span.end - span.start) * plotW;
			cursorLine.style.display = 'block';
			cursorLine.style.left = (cx * rect.width / VIEW_W) + 'px';

			var tipW = tip.offsetWidth;
			var left = px + 14;
			if (left + tipW > rect.width)
				left = px - tipW - 14;
			tip.style.left = Math.max(0, left) + 'px';
			tip.style.top = '12px';
		});

		chartBox.addEventListener('mouseleave', function() {
			tip.style.display = 'none';
			cursorLine.style.display = 'none';
		});

		var note = E('div', { 'class': 'cbi-value-description' }, []);
		var summary = E('div', { 'class': 'cbi-value-description' }, ['']);

		var startInput = E('input', { 'class': 'cbi-input-text', type: 'datetime-local',
			value: toInput(range.start), style: 'width:200px' });
		var endInput = E('input', { 'class': 'cbi-input-text', type: 'datetime-local',
			value: toInput(range.end), style: 'width:200px' });


		/* Only touch the DOM when the drawing actually changed; replacing the
		   markup on every poll is what made the page flicker. */
		function draw(showLoading) {
			if (live) {
				range.end = Date.now();
				range.start = range.end - duration;
			}
			if (showLoading)
				chartBox.innerHTML = '<p style="color:#888;margin:8px 0">' + _('加载中…') + '</p>';
			return loadSeries(range.start, range.end).then(function(points) {
				current.points = points;
				current.span = { start: range.start, end: range.end };
				var svg = chartHtml(points, range);
				if (svg !== lastSvg) {
					lastSvg = svg;
					chartBox.innerHTML = svg;
					chartBox.appendChild(cursorLine);
					chartBox.appendChild(tip);
				}
				summary.textContent = toInput(range.start).replace('T', ' ') + ' — ' +
					toInput(range.end).replace('T', ' ') + ' · ' +
					points.length + _(' 个采样点');
			}).catch(function(err) {
				chartBox.innerHTML = '<p style="color:' + COLOR_OFF + '">' +
					_('读取历史失败：') + err + '</p>';
			});
		}

		function setRange(start, end) {
			range.start = start;
			range.end = end;
			startInput.value = toInput(start);
			endInput.value = toInput(end);
			return draw(true);
		}

		function presetButton(label, fn) {
			return E('button', {
				'class': 'cbi-button',
				style: 'margin-right:8px',
				'click': ui.createHandlerFn(this, fn)
			}, [ label ]);
		}

		var controls = E('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0 10px' }, [
			presetButton(_('近 24 小时'), function() {
				var t = Date.now();
				live = true; duration = 24 * HOUR;
				return setRange(t - duration, t);
			}),
			presetButton(_('近 3 天'), function() {
				var t = Date.now();
				live = true; duration = 72 * HOUR;
				return setRange(t - duration, t);
			}),
			presetButton(_('近 7 天'), function() {
				var t = Date.now();
				live = true; duration = 168 * HOUR;
				return setRange(t - duration, t);
			}),
			presetButton(_('本周'), function() {
				var t = Date.now();
				var d = new Date();
				d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
				d.setHours(0, 0, 0, 0);
				live = false;
				return setRange(d.getTime(), t);
			}),
			E('span', { style: 'margin-left:10px;color:#666;font-size:13px' }, [ _('自定义：') ]),
			startInput,
			E('span', { style: 'color:#666' }, [ '—' ]),
			endInput,
			E('button', {
				'class': 'cbi-button cbi-button-apply',
				'click': ui.createHandlerFn(this, function() {
					var s = fromInput(startInput.value);
					var e = fromInput(endInput.value);
					if (isNaN(s) || isNaN(e) || e <= s)
						return ui.addNotification(null,
							E('p', [ _('结束时间必须晚于开始时间。') ]), 'danger');
					live = false;
					return setRange(s, e);
				})
			}, [ _('应用') ])
		]);

		var fields = {
			target: E('input', { 'class': 'cbi-input-text', type: 'number', step: '0.5',
				min: '16', max: '30', value: control.target_temperature !== undefined ? control.target_temperature : 26 }),
			hysteresis: E('input', { 'class': 'cbi-input-text', type: 'number', step: '0.1',
				min: '0.1', max: '3', value: control.hysteresis !== undefined ? control.hysteresis : 0.5 }),
			interval: E('input', { 'class': 'cbi-input-text', type: 'number', step: '30',
				min: '0', max: '3600', value: control.min_interval_seconds !== undefined ? control.min_interval_seconds : 300 }),
			spMin: E('input', { 'class': 'cbi-input-text', type: 'number', step: '0.5',
				min: '16', max: '30', value: control.setpoint_min !== undefined ? control.setpoint_min : 18 }),
			spMax: E('input', { 'class': 'cbi-input-text', type: 'number', step: '0.5',
				min: '16', max: '30', value: control.setpoint_max !== undefined ? control.setpoint_max : 30 }),
			autoStep: E('input', { type: 'checkbox', checked: control.auto_step !== false ? true : null }),
			enabled: E('input', { type: 'checkbox', checked: control.enabled ? true : null }),
			paused: E('input', { type: 'checkbox', checked: control.paused ? true : null })
		};

		var intervalHint = E('div', { 'class': 'cbi-value-description' }, ['']);

		function updateIntervalHint() {
			var v = Number(fields.interval.value);
			intervalHint.innerHTML = '';
			if (!(v > 0)) {
				intervalHint.appendChild(E('span', { style: 'color:#555' }, [
					_('不限制间隔，每轮采样（约 60 秒）最多动作一次。')
				]));
				return;
			}
			if (v < SAFE_INTERVAL) {
				intervalHint.appendChild(E('span', { style: 'color:' + COLOR_WARN + ';line-height:1.6' }, [
					E('b', [ _('低于 5 分钟：') ]),
					_('压缩机在短时间内会被反复加载。频繁启停会让启动电流冲击变大、'
						+ '润滑油回流不足，长期会缩短压缩机寿命。')
					+ ' ' + _('调试时可临时调低，日常建议保持 300 秒以上。')
				]));
			} else {
				intervalHint.textContent = _('两次调节之间的最短秒数。');
			}
		}

		fields.interval.addEventListener('input', updateIntervalHint);

		function row(title, description, input) {
			return E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, [ title ]),
				E('div', { 'class': 'cbi-value-field' }, [
					input,
					description ? E('div', { 'class': 'cbi-value-description' }, [ description ]) : ''
				])
			]);
		}

		function num(el) {
			var v = parseFloat(el.value);
			return isNaN(v) ? null : v;
		}

		/* Leave the box alone while it has focus, otherwise overwrite it. */
		function syncNumber(el, value) {
			if (document.activeElement === el)
				return;
			if (value === undefined || value === null)
				return;
			if (String(el.value) !== String(value))
				el.value = value;
		}

		function save() {
			var cfg = config;
			cfg.control = cfg.control || {};
			cfg.control.enabled = !!fields.enabled.checked;
			cfg.control.paused = !!fields.paused.checked;
			cfg.control.auto_step = !!fields.autoStep.checked;
			if (num(fields.target) !== null)
				cfg.control.target_temperature = num(fields.target);
			if (num(fields.hysteresis) !== null)
				cfg.control.hysteresis = num(fields.hysteresis);
			if (num(fields.interval) !== null)
				cfg.control.min_interval_seconds = num(fields.interval);
			if (num(fields.spMin) !== null)
				cfg.control.setpoint_min = num(fields.spMin);
			if (num(fields.spMax) !== null)
				cfg.control.setpoint_max = num(fields.spMax);

			return fs.write(CONFIG_PATH, JSON.stringify(cfg, null, 2), 384).then(function() {
				note.textContent = _('已保存，约 60 秒内生效（守护进程会自动重载配置）。');
				ui.addNotification(null, E('p', [ _('设置已保存。') ]), 'info');
			}).catch(function(err) {
				note.textContent = _('保存失败：') + err;
				ui.addNotification(null, E('p', [ _('保存失败：') + err ]), 'danger');
			});
		}

		function set(id, text, color) {
			var el = document.getElementById(id);
			if (!el)
				return;
			el.textContent = text;
			el.style.color = color || '#222';
		}

		function refresh() {
			Promise.all([readJson(STATUS_PATH), readJson(CONFIG_PATH)]).then(function(res) {
				var st = res[0] || {};
				var cf = res[1] || {};
				var lowBattery = typeof st.battery === 'number' && st.battery < 10;

				set('cl-temp', fmt(st.sensor_c, 2, ' °C'), tempColor(st));
				set('cl-hum', fmt(st.humidity, 1, ' %'));
				set('cl-bat', typeof st.battery === 'number' ? st.battery + ' %' : '—',
					lowBattery ? COLOR_HOT : '#222');
				set('cl-ac', st.ac_power ? _('运行中') : _('已关闭'));
				set('cl-set', fmt(st.ac_target, 1, ' °C'));
				set('cl-target', fmt(st.target, 1, ' °C'));
				set('cl-ind', fmt(st.ac_indoor, 1, ' °C'));
				set('cl-action', st.action || '—');
				set('cl-ts', st.ts || '—');

				var adaptive = [];
				if (typeof st.gain === 'number')
					adaptive.push(_('步长系数 ') + st.gain.toFixed(2));
				adaptive.push(typeof st.swing === 'number'
					? _('近 3 小时摆动 ') + st.swing.toFixed(1) + '°C'
					: _('近 3 小时摆动 采样不足'));
				set('cl-adaptive', adaptive.join(' · '));

				if (cf.control) {
					/* a save must not resurrect numbers the page loaded hours ago */
					config = cf;
					fields.enabled.checked = !!cf.control.enabled;
					fields.paused.checked = !!cf.control.paused;
					fields.autoStep.checked = cf.control.auto_step !== false;
					syncNumber(fields.target, cf.control.target_temperature);
					syncNumber(fields.hysteresis, cf.control.hysteresis);
					syncNumber(fields.interval, cf.control.min_interval_seconds);
					syncNumber(fields.spMin, cf.control.setpoint_min);
					syncNumber(fields.spMax, cf.control.setpoint_max);
				}
			});
		}

		var page = E('div', { 'class': 'cbi-map' }, [
			E('h2', { name: 'content' }, [ _('空调远端控温') ]),
			E('div', { 'class': 'cbi-map-descr' }, [
				_('用易微联温度计作为远端测点，通过局域网微调美的空调的设定温度。'),
				E('br'),
				_('系统不控制开关机——空调关着时它什么也不做。')
			]),

			E('div', { 'class': 'cbi-section' }, [
				E('h3', [ _('当前状态') ]),
				E('div', { style: 'display:flex;gap:12px;flex-wrap:wrap;margin:12px 0' }, [
					tile(_('远端室温'), 'cl-temp'),
					tile(_('湿度'), 'cl-hum'),
					tile(_('空调'), 'cl-ac'),
					tile(_('空调设定'), 'cl-set'),
					tile(_('目标温度'), 'cl-target'),
					tile(_('回风温度'), 'cl-ind'),
					tile(_('温度计电量'), 'cl-bat')
				]),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, [ _('本轮动作') ]),
					E('div', { 'class': 'cbi-value-field' }, [
						E('span', { id: 'cl-action', style: 'font-weight:600' }, [ status.action || '—' ]),
						E('div', { 'class': 'cbi-value-description' }, [
							E('span', { id: 'cl-adaptive' }, [ '—' ]),
							E('br'),
							_('采样时间：'), E('span', { id: 'cl-ts' }, [ status.ts || '—' ])
						])
					])
				])
			]),

			E('div', { 'class': 'cbi-section' }, [
				E('h3', [ _('历史曲线') ]),
				controls,
				summary,
				legend(),
				chartBox
			]),

			E('div', { 'class': 'cbi-section' }, [
				E('h3', [ _('设置') ]),
				E('div', { 'class': 'cbi-section-node' }, [
					row(_('启用自动调节'), _('关闭后只记录、不动作。'), fields.enabled),
					row(_('暂停'), _('勾选后立即停止一切动作，但继续记录。'), fields.paused),
					row(_('目标温度'), _('你希望温度计所在位置达到的温度。'), fields.target),
					row(_('死区'), _('室温偏离目标超过这个值才动作，单位 °C。'), fields.hysteresis),
					E('div', { 'class': 'cbi-value' }, [
						E('label', { 'class': 'cbi-value-title' }, [ _('动作最小间隔（秒）') ]),
						E('div', { 'class': 'cbi-value-field' }, [fields.interval, intervalHint])
					]),
					row(_('设定温度下限'), _('空调设定温度能调到的最低值。'), fields.spMin),
					row(_('设定温度上限'), _('空调设定温度能调到的最高值。'), fields.spMax),
					row(_('自适应步长'),
						_('按偏差大小决定每次调多少：离得远走大步，靠近了走小步，'
							+ '并在检测到过冲后自动收小，让室温稳定在小幅摆动内。'
							+ '关掉则每次固定走最大步长。'), fields.autoStep)
				]),
				E('div', { 'class': 'cbi-page-actions' }, [
					note,
					E('button', {
						'class': 'cbi-button cbi-button-apply',
						'click': ui.createHandlerFn(this, save)
					}, [ _('保存设置') ])
				])
			])
		]);

		updateIntervalHint();
		setTimeout(function() {
			refresh();
			draw(true);
		}, 0);

		var tick = 0;
		poll.add(function() {
			refresh();
			tick += 1;
			if (live && tick % 4 === 0)
				draw(false);
		}, 15);

		return page;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
