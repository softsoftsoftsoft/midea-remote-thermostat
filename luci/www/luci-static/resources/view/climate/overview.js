'use strict';
'require view';
'require fs';
'require ui';
'require poll';

var STATUS_PATH = '/tmp/climate_status.json';
var CONFIG_PATH = '/opt/climate/config.json';
var LOG_DIR = '/opt/climate/logs/';

var UPLOT_JS = 'climate/uplot.js';
var UPLOT_CSS = 'climate/uplot.css';

var COLOR_HOT = '#d43f3a';
var COLOR_COLD = '#3d7dbf';
var COLOR_WARN = '#d98324';
var COLOR_TEMP = '#e07800';
var COLOR_INDOOR = '#8a63d2';
var COLOR_SET = '#3d7dbf';
var COLOR_TARGET = '#2f9e44';
var COLOR_ON = '#2f9e44';
var COLOR_OFF = '#d43f3a';

var SAFE_INTERVAL = 300;
var HOUR = 3600 * 1000;
var CHART_H = 320;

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
			marks.push({ ms: (points[i - 1].ms + p.ms) / 2, on: p.p });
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

/* uPlot is loaded on demand; the vendored build is an IIFE that sets window.uPlot. */
var uplotPromise = null;
function loadUplot() {
	if (window.uPlot)
		return Promise.resolve();
	if (uplotPromise)
		return uplotPromise;

	uplotPromise = new Promise(function(resolve, reject) {
		var link = document.createElement('link');
		link.rel = 'stylesheet';
		link.href = L.resource(UPLOT_CSS);
		document.head.appendChild(link);

		var script = document.createElement('script');
		script.src = L.resource(UPLOT_JS);
		script.onload = function() { resolve(); };
		script.onerror = function() { reject(new Error('uPlot 加载失败')); };
		document.head.appendChild(script);
	});
	return uplotPromise;
}

/* uPlot wants column arrays aligned to a strictly increasing x; a long gap gets
   an empty column entry so spanGaps:false breaks the line there. */
function buildData(points, span) {
	var gapMs = Math.max(10 * 60 * 1000, medianGap(points) * 3);
	var xs = [], temp = [], indoor = [], target = [], sp = [];
	var prev = null;

	points.forEach(function(p) {
		if (prev !== null && p.ms - prev > gapMs) {
			xs.push((prev + p.ms) / 2000);
			temp.push(null); indoor.push(null); target.push(null); sp.push(null);
		}
		xs.push(p.ms / 1000);
		temp.push(p.t);
		indoor.push(typeof p.ind === 'number' ? p.ind : null);
		target.push(typeof p.tgt === 'number' ? p.tgt : null);
		sp.push((p.p === true && typeof p.sp === 'number') ? p.sp : null);
		prev = p.ms;
	});

	/* uPlot derives the x extent from the data, so the requested window is
	   framed with two empty points. A fixed range option would instead make the
	   scale constant and swallow setScale() from the drag handler. */
	function pad(x, series) {
		if (x < xs[0]) {
			xs.unshift(x);
			series.forEach(function(c) { c.unshift(null); });
		}
	}
	if (xs.length) {
		if (span.start / 1000 < xs[0] - 1)
			pad(span.start / 1000, [temp, indoor, target, sp]);
		if (span.end / 1000 > xs[xs.length - 1] + 1) {
			xs.push(span.end / 1000);
			[temp, indoor, target, sp].forEach(function(c) { c.push(null); });
		}
	}

	return { data: [xs, temp, indoor, target, sp], gapMs: gapMs };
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
		var live = true;
		var duration = 24 * HOUR;
		var points = [];
		var plot = null;
		var chartReady = false;

		var chartBox = E('div', { id: 'climate-chart', style: 'width:100%' },
			[ E('p', { style: 'color:#888;margin:8px 0' }, [ _('加载中…') ]) ]);
		var summary = E('div', { 'class': 'cbi-value-description' }, ['']);
		var note = E('div', { 'class': 'cbi-value-description' }, []);

		var startInput = E('input', { 'class': 'cbi-input-text', type: 'datetime-local',
			value: toInput(range.start), style: 'width:200px' });
		var endInput = E('input', { 'class': 'cbi-input-text', type: 'datetime-local',
			value: toInput(range.end), style: 'width:200px' });

		function drawChart() {
			if (!points.length) {
				chartBox.innerHTML = '<p style="color:#888;margin:8px 0">' +
					_('这个区间内没有数据。') + '</p>';
				return;
			}

			var built = buildData(points, range);
			var marks = powerMarks(points).marks;
			var bands = powerMarks(points).bands;
			var spanMs = range.end - range.start;
			var width = chartBox.clientWidth || 900;

			var opts = {
				width: width,
				height: CHART_H,
				padding: [8, 44, 2, 8],
				legend: { show: true, live: true },
				cursor: {
					drag: { x: false, y: false },
					y: false,          /* a horizontal crosshair across the whole plot is noise */
					points: { size: 5 }
				},
				scales: {
					x: { time: true },
					y: {
						range: function(u, min, max) {
							var lo = Math.floor(min), hi = Math.ceil(max);
							if (hi - lo < 2) { lo -= 1; hi += 1; }
							return [lo, hi];
						}
					}
				},
				axes: [
					{
						stroke: '#9a9a9a',
						font: '11px sans-serif',
						grid: { stroke: '#f0f0f0', width: 1 },
						ticks: { stroke: '#e6e6e6', width: 1, size: 4 },
						/* uPlot cannot know how wide our formatted labels are, so the
						   number of ticks is fixed here instead of auto-detected. */
						splits: function(u) {
							var lo = u.scales.x.min, hi = u.scales.x.max;
							var out = [];
							for (var i = 0; i <= 4; i++)
								out.push(lo + (hi - lo) * i / 4);
							return out;
						},
						values: function(u, vals) {
							return vals.map(function(v) { return tickLabel(v * 1000, spanMs); });
						}
					},
					{
						size: 50,
						stroke: '#9a9a9a',
						font: '11px sans-serif',
						grid: { stroke: '#f0f0f0', width: 1 },
						ticks: { stroke: '#e6e6e6', width: 1, size: 4 },
						splits: function(u) {
							var lo = u.scales.y.min, hi = u.scales.y.max;
							var span = hi - lo;
							var step = span <= 9 ? 1 : (span <= 20 ? 2 : 5);
							var out = [];
							for (var v = Math.ceil(lo / step) * step; v <= hi; v += step)
								out.push(v);
							return out;
						},
						values: function(u, vals) {
							return vals.map(function(v) { return String(v); });
						}
					}
				],
				series: [
					{
						label: _('时间'),
						value: function(u, v) {
							return v == null ? '--' : tickLabel(v * 1000, spanMs);
						}
					},
					{ label: _('远端室温'), stroke: COLOR_TEMP, width: 2, spanGaps: false },
					{ label: _('空调回风'), stroke: COLOR_INDOOR, width: 1.6, spanGaps: false },
					{ label: _('目标温度'), stroke: COLOR_TARGET, width: 1, dash: [6, 5], spanGaps: false },
					{ label: _('空调设定'), stroke: COLOR_SET, width: 1.2, dash: [4, 3], spanGaps: false }
				],
				hooks: {
					ready: [ function() {
						chartReady = true;
					} ],
					/* A drag-zoom only changes uPlot's scale; mirror it back into the
					   date pickers so the two never disagree. */
					setScale: [ function(u, key) {
						if (key !== 'x')
							return;
						var lo = u.scales.x.min, hi = u.scales.x.max;
						if (!isFinite(lo) || !isFinite(hi))
							return;
						/* fires on programmatic redraws too; only a real change means
						   the user dragged the axis */
						if (Math.abs(lo * 1000 - range.start) < 30000 &&
						    Math.abs(hi * 1000 - range.end) < 30000)
							return;
						live = false;
						range.start = lo * 1000;
						range.end = hi * 1000;
						startInput.value = toInput(range.start);
						endInput.value = toInput(range.end);
						summary.textContent = toInput(range.start).replace('T', ' ') + ' — ' +
							toInput(range.end).replace('T', ' ') + ' · ' +
							points.length + _(' 个采样点');
					} ],
					draw: [ function(u) {
						/* uPlot paints the canvas in device pixels, so every
						   coordinate below has to as well. */
						/* u.bbox and valToPos(..., true) are both device pixels; the
						   context is not scaled, so line widths and fonts need the
						   ratio applied by hand. uPlot exposes no u.pxRatio. */
						var ctx = u.ctx;
						var px = window.devicePixelRatio || 1;
						var left = u.bbox.left, top = u.bbox.top;
						var w = u.bbox.width, h = u.bbox.height;
						var right = left + w;
						ctx.save();

						/* shut-down stretches: a veil painted over the series */
						bands.forEach(function(b) {
							var x0 = Math.max(left, u.valToPos(b[0] / 1000, 'x', true));
							var x1 = Math.min(right, u.valToPos(b[1] / 1000, 'x', true));
							if (!isFinite(x0) || !isFinite(x1) || x1 <= x0)
								return;
							ctx.fillStyle = 'rgba(189,189,189,0.72)';
							ctx.fillRect(x0, top, x1 - x0, h);
						});

						/* on/off markers: every line first, then every label, so a
						   neighbouring line cannot cut through a label */
						var visible = [];
						marks.forEach(function(m) {
							var x = u.valToPos(m.ms / 1000, 'x', true);
							if (!isFinite(x) || x < left || x > right)
								return;
							visible.push({ x: x, on: m.on, ms: m.ms });
							ctx.strokeStyle = m.on ? COLOR_ON : COLOR_OFF;
							ctx.lineWidth = 3 * px;
							ctx.beginPath();
							ctx.moveTo(x, top);
							ctx.lineTo(x, top + h);
							ctx.stroke();
						});

						var lastLabel = -1e9;
						ctx.font = '600 ' + Math.round(10 * px) + 'px sans-serif';
						ctx.textAlign = 'center';
						ctx.textBaseline = 'top';
						visible.forEach(function(m) {
							if (Math.abs(m.x - lastLabel) < 34 * px)
								return;
							lastLabel = m.x;
							var color = m.on ? COLOR_ON : COLOR_OFF;
							var text = clock(new Date(m.ms));
							var tx = Math.min(Math.max(m.x, left + 16 * px), right - 16 * px);
							ctx.lineWidth = 3 * px;
							ctx.strokeStyle = 'rgba(255,255,255,0.92)';
							ctx.strokeText(text, tx, top + 2 * px);
							ctx.fillStyle = color;
							ctx.fillText(text, tx, top + 2 * px);
						});

						ctx.restore();
					} ]
				}
			};

			if (plot) {
				plot.destroy();
				plot = null;
			}
			chartReady = false;
			chartBox.innerHTML = '';
			plot = new window.uPlot(opts, built.data, chartBox);
			attachDrag(plot, { start: range.start, end: range.end });
		}

		/* uPlot's built-in drag did not fire on this page, so the box-select is
		   implemented directly: drag horizontally to zoom, double-click to go
		   back to the window that was loaded. */
		function attachDrag(u, initial) {
			var over = u.over;
			if (!over)
				return;
			var dpr = window.devicePixelRatio || 1;
			var startPx = null;

			function offsetPx(e) {
				var r = over.getBoundingClientRect();
				return Math.max(0, Math.min(r.width, e.clientX - r.left));
			}

			over.addEventListener('mousedown', function(e) {
				if (e.button !== 0)
					return;
				startPx = offsetPx(e);
				e.preventDefault();
			});

			over.addEventListener('mousemove', function(e) {
				if (startPx === null)
					return;
				var cur = offsetPx(e);
				u.setSelect({
					left: Math.min(startPx, cur),
					top: 0,
					width: Math.abs(cur - startPx),
					height: u.bbox.height / dpr
				}, false);
			});

			window.addEventListener('mouseup', function(e) {
				if (startPx === null || !u.over || !u.over.isConnected)
					return;
				var cur = offsetPx(e);
				var a = Math.min(startPx, cur), b = Math.max(startPx, cur);
				startPx = null;
				u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
				if (b - a < 8)
					return;
				var t0 = u.posToVal(a, 'x'), t1 = u.posToVal(b, 'x');
				if (!isFinite(t0) || !isFinite(t1) || (t1 - t0) < 60)
					return;
				u.setScale('x', { min: t0, max: t1 });
			});

			over.addEventListener('dblclick', function() {
				u.setScale('x', { min: initial.start / 1000, max: initial.end / 1000 });
			});
		}

		function draw(showLoading) {
			if (live) {
				range.end = Date.now();
				range.start = range.end - duration;
			}
			if (showLoading)
				chartBox.innerHTML = '<p style="color:#888;margin:8px 0">' + _('加载中…') + '</p>';

			return loadSeries(range.start, range.end).then(function(pts) {
				points = pts;
				summary.textContent = toInput(range.start).replace('T', ' ') + ' — ' +
					toInput(range.end).replace('T', ' ') + ' · ' +
					points.length + _(' 个采样点');
				return loadUplot();
			}).then(function() {
				drawChart();
			}).catch(function(err) {
				chartBox.innerHTML = '<p style="color:' + COLOR_OFF + '">' +
					_('图表加载失败：') + err + '</p>';
			});
		}

		function setRange(start, end) {
			range.start = start;
			range.end = end;
			startInput.value = toInput(start);
			endInput.value = toInput(end);
			return draw(true);
		}

		window.addEventListener('resize', function() {
			if (plot)
				plot.setSize({ width: chartBox.clientWidth || 900, height: CHART_H });
		});

		function presetButton(label, fn) {
			return E('button', {
				'class': 'cbi-button',
				style: 'margin-right:8px',
				'click': ui.createHandlerFn(this, fn)
			}, [ label ]);
		}

		var controls = E('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0 10px' }, [
			presetButton(_('近 24 小时'), function() {
				var t = Date.now(); live = true; duration = 24 * HOUR;
				return setRange(t - duration, t);
			}),
			presetButton(_('近 3 天'), function() {
				var t = Date.now(); live = true; duration = 72 * HOUR;
				return setRange(t - duration, t);
			}),
			presetButton(_('近 7 天'), function() {
				var t = Date.now(); live = true; duration = 168 * HOUR;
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
				E('div', { 'class': 'cbi-value-description', style: 'margin:2px 0 8px;line-height:1.8' }, [
					_('灰色底纹＝空调关机时段（曲线会一起变淡） · '),
					E('span', { style: 'color:' + COLOR_ON + ';font-weight:600' }, [ _('绿色竖线＝开机') ]),
					' · ',
					E('span', { style: 'color:' + COLOR_OFF + ';font-weight:600' }, [ _('红色竖线＝关机') ]),
					' · ',
					_('在图上拖动可放大时间轴，双击恢复')
				]),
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
