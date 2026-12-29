// Standalone, offline sample in the workspace drawer.
window.showProduct = (root, tab, close, stopped, file) => {
  const { icon, mark, avatar } = art;
  const tabs = [['preview', 'preview', '预览'], ['diff', 'code', '变更'], ['trace', 'trace', '追溯']];
  const names = ['领队', '界面', '图表', '验收'];
  const files = [
    ['Route.tsx', 1, 'M', ` <RouteCover route={route} />
-<Distance value={route.km} />
+<div className="metrics">
+  <Stat label="里程" value="12.8 km" />
+  <Stat label="爬升" value="860 m" />
+  <Stat label="用时" value="5.5 h" />
+</div>
+<Elevation points={route.points} />`],
    ['Elevation.tsx', 2, 'A', `+export function Elevation({ points }) {
+  const [at, setAt] = useState(34)
+  return <figure>
+    <Readout point={points[at]} />
+    <Profile points={points} at={at}
+      onMove={setAt} />
+  </figure>
+}`],
    ['route.css', 1, 'M', ` .metrics {
-  display: block;
+  display: grid;
+  grid-template-columns: repeat(3, 1fr);
+  font-variant-numeric: tabular-nums;
 }
+.profile { width: 100%; }`],
  ];
  const history = [
    ['14:28', 0, '安排界面和图表并行开发。'],
    ['14:29', 1, '新增里程、爬升和用时。', 0],
    ['14:30', 2, '完成海拔图，支持拖动查看读数。', 1],
    ['14:31', 1, '合并 3 个文件，交给验收。', 2],
    ['14:32', 3, stopped ? '复核 320px 排版时本轮已停止。' : '正在复核 320px 下的排版和图表。'],
  ];

  // One sample every 200 m along the loop. Total ascent: 860 m.
  const heights = [
    1460, 1480, 1510, 1530, 1520, 1540, 1580, 1630, 1640,
    1670, 1650, 1680, 1700, 1750, 1790, 1770, 1780,
    1830, 1870, 1890, 1880, 1900, 1950, 1960, 2010,
    2000, 2020, 2060, 2050, 2090, 2100, 2130, 2160,
    2160, 2180, 2150, 2110, 2070, 2090, 2060, 2040,
    2010, 1940, 1920, 1900, 1910, 1880, 1840, 1830,
    1790, 1750, 1770, 1740, 1680, 1650, 1630, 1600,
    1560, 1570, 1550, 1540, 1500, 1490, 1480, 1460,
  ];
  const peak = heights.indexOf(Math.max(...heights));
  const last = heights.length - 1;
  const y = height => (2200 - height) / 8;
  const line = heights.map((h, i) => `${i * 4},${y(h)}`).join(' ');
  const preview = `<article class="rp-page" aria-label="Ridgeline 路线页">
    <div class="rp-landscape">
      <div class="rp-brand">${mark} RIDGELINE <span>TRAIL 07</span></div>
      <h2>暮色山径</h2><i lang="en">Dusk Ridge</i>
    </div>
    <dl class="rp-stats">
      <div><dt>里程</dt><dd>12.8 <span>km</span></dd></div>
      <div><dt>爬升</dt><dd>860 <span>m</span></dd></div>
      <div><dt>用时</dt><dd>5.5 <span>h</span></dd></div>
    </dl>
    <div class="rp-elevation">
      <div class="rp-legend"><b>海拔变化</b><span></span></div>
      <div class="rp-chart">
        <svg viewBox="0 0 256 100" preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id="rp-fill" x2="0" y2="1">
            <stop stop-color="#ffb381" stop-opacity=".42"/><stop offset="1" stop-color="#f47288" stop-opacity=".04"/>
          </linearGradient></defs>
          <path d="M0 0H256M0 50H256M0 100H256" fill="none" stroke="currentColor" stroke-opacity=".26" stroke-dasharray="2 4"/>
          <polygon points="0,100 ${line} 256,100" fill="url(#rp-fill)"/>
          <polyline points="${line}" fill="none" stroke="#ffbd8b" stroke-width="1.8" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
        </svg>
        <div class="rp-axis"><span>2,200</span><span>1,800</span><span>1,400</span></div>
        <div class="rp-pin"></div>
        <input type="range" min="0" max="${last}" value="${peak}" aria-label="沿路线查看海拔">
      </div>
      <div class="rp-distance"><span>0 km</span><span>3.2</span><span>6.4</span><span>9.6</span><span>12.8 km</span></div>
    </div>
    <p>穿过松林登顶，沿湖畔小径返回。</p>
  </article>`;

  const changes = files.map(([name, author, type, patch], i) => `<details class="rp-file" ${i ? '' : 'open'}>
    <summary>${icon('right', 15)}<span class="rp-${type}">${type}</span><strong>${name}</strong>${avatar(author, 20)}${names[author]}</summary>
    <pre>${patch.split('\n').map(line => {
      const kind = line[0] === '+' ? 'rp-plus' : line[0] === '-' ? 'rp-minus' : '';
      return `<span class="${kind}">${line.replaceAll('<', '&lt;')}</span>`;
    }).join('')}</pre>
  </details>`).join('');
  const trace = `<ol class="rp-log">${history.map(([time, id, event, file]) => `<li>${avatar(id, 26)}
    <div><div class="rp-meta"><strong>${names[id]}</strong><time>${time}</time></div>${event}
    ${file === undefined ? '' : `<button data-rp-file="${file}">${icon('file', 14)}${files[file][0]}</button>`}</div>
  </li>`).join('')}</ol>`;

  root.innerHTML = `<section class="rp" aria-label="产物">
    <div class="rp-bar">${tabs.map(([key, glyph, title]) => `<button data-rp-tab="${key}">${icon(glyph, 16)}${title}${key === 'diff' ? `<small>${files.length}</small>` : ''}</button>`).join('')}
      <button class="rp-close" aria-label="关闭产物" title="关闭产物">${icon('close', 18)}</button></div>
    <div class="rp-pane" data-rp-pane="preview">${preview}</div>
    <div class="rp-pane" data-rp-pane="diff">${changes}</div>
    <div class="rp-pane" data-rp-pane="trace">${trace}</div>
  </section>`;
  const buttons = root.querySelectorAll('[data-rp-tab]');
  const panes = root.querySelectorAll('[data-rp-pane]');
  function activate(key) {
    buttons.forEach(button => button.setAttribute('aria-pressed', button.dataset.rpTab === key));
    panes.forEach(pane => { pane.hidden = pane.dataset.rpPane !== key; });
  }
  activate(tab || 'preview');
  buttons.forEach(button => button.onclick = () => activate(button.dataset.rpTab));
  root.querySelector('.rp-close').onclick = () => close();
  function selectFile(index) {
    activate('diff');
    const details = root.querySelectorAll('.rp-file');
    const selected = details[index];
    details.forEach(item => item.open = item === selected);
    selected.querySelector('summary').focus({ preventScroll: true });
    selected.scrollIntoView({ block: 'nearest' });
  }
  root.querySelectorAll('[data-rp-file]').forEach(button => {
    button.onclick = () => selectFile(button.dataset.rpFile);
  });
  if (file !== undefined) selectFile(file);

  const slider = root.querySelector('.rp-chart input');
  const pin = root.querySelector('.rp-pin');
  const legend = root.querySelector('.rp-legend span');
  function readout() {
    const i = slider.valueAsNumber;
    const height = heights[i].toLocaleString('en-US');
    legend.textContent = `${(i / 5).toFixed(1)} km · ${height} m`;
    slider.setAttribute('aria-valuetext', `${i / 5} 公里，海拔 ${height} 米`);
    pin.style.left = `${i / last * 100}%`;
    pin.style.top = `${y(heights[i])}%`;
  }
  slider.oninput = readout;
  slider.onpointermove = event => {
    if (event.pointerType !== 'mouse' || event.buttons) return;
    slider.value = Math.round(event.offsetX / slider.clientWidth * last);
    readout();
  };
  readout();
};
