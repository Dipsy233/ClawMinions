// Local transcript only. The inspection commands never invoke a shell.
(() => {
  const crew = [
    ['领队', '◕ᴗ◕', '等待验收', 24],
    ['界面', '•ᴗ•', '已合并路线页', 47],
    ['图表', '⊙_⊙', '已接入海拔图', 52],
    ['验收', 'ᵔᴥᵔ', '正在复核 320px 布局', 61],
  ];
  const mail = [
    ['14:28', '你', 0, '给「暮色山径」加一张海拔图，里程、爬升和用时也放上去。手机上要看得清。'],
    ['14:28', 0, '你', '界面和图表并行做，合并后再测手机布局。'],
    ['14:29', 0, '全员', '先用暮色山径的实测数据：12.8 km，累计爬升 860 m，预计 5.5 h。'],
    ['14:29', 1, 2, '手机上图的宽度会变，能跟着容器缩放吗？'],
    ['14:30', 2, 1, '可以。海拔图接好了，拖动曲线能看沿途海拔。'],
    ['14:30', 2, 3, '最高点在 6.8 km，海拔 2,180 m。麻烦核对一下峰值的位置。'],
    ['14:31', 1, 3, '路线页合好了，帮我看看小屏上这三个数字会不会挤。'],
    ['14:32', 3, 1, '375 和 390 px 都能排成一行，再测 320 px。'],
  ];
  const files = [
    ['M', 'src/pages/Route.tsx', 1, ` <RouteCover route={route} />
-<Distance value={route.km} />
+<div className="metrics">
+  <Stat label="里程" value="12.8 km" />
+  <Stat label="爬升" value="860 m" />
+  <Stat label="用时" value="5.5 h" />
+</div>
+<Elevation points={route.points} />`],
    ['A', 'src/components/Elevation.tsx', 2, `+export function Elevation({ points }) {
+  const [at, setAt] = useState(34)
+  return <figure>
+    <Readout point={points[at]} />
+    <Profile points={points} at={at}
+      onMove={setAt} />
+  </figure>
+}`],
    ['M', 'src/styles/route.css', 1, ` .metrics {
-  display: block;
+  display: grid;
+  grid-template-columns: repeat(3, 1fr);
+  font-variant-numeric: tabular-nums;
 }
+.profile { width: 100%; }`],
  ];
  const person = i => i === '你' ? '<b class="term-you">你</b>'
    : `<b class="term-person term-p${i}"><span aria-hidden="true">${crew[i][1]}</span>${crew[i][0]}</b>`;
  const panels = {
    crew: () => `<h2>成员 · 4</h2>${crew.map(([, , state], i) => `<div class="term-row">
      <span>${i ? (i === 3 ? '└─ ' : '├─ ') : ''}${person(i)}</span>${state}</div>`).join('')}`,
    stats: () => `<h2>上下文占用</h2>${crew.map(([, , , pct], i) => `<div class="term-row">
      ${person(i)}<span class="term-meter"><i style="width:${pct}%"></i></span>${pct}%</div>`).join('')}`,
    files: () => `<h2>文件变更 · 3</h2>${files.map(([op, name, i, patch], index) => `<details ${index ? '' : 'open'}>
      <summary><b>${op}</b> ${name} <span>${crew[i][0]}</span></summary>
      <pre>${patch.replaceAll('<', '&lt;').split('\n').map(line => line.startsWith('-') ? `<del>${line}</del>` : line).join('\n')}</pre></details>`).join('')}`,
  };

  window.renderTerminal = root => {
    root.innerHTML = `<section class="term-screen" aria-label="ClawMinions 终端">
      <header><strong><span>~~\\_▲_/~~</span> ClawMinions</strong>
        <span><span>~/projects/</span>ridgeline</span><b>● 进行中</b></header>
      <div class="term-history" role="log" aria-label="团队通信"></div>
      <div class="term-inspect" hidden></div>
      <div class="term-activity">${person(3)}<span>正在复核 320px 排版</span></div>
      <form><label><b>›</b><input aria-label="发给领队" placeholder="给领队补充要求…" autocomplete="off"></label>
        <button type="submit" disabled>发送 ↵</button></form>
      <footer><span>04:16　18.6k tokens<span>　79 tok/s</span></span>
        <button data-panel="" hidden>Esc 返回</button>
        ${Object.keys(panels).map(key => `<button data-panel="${key}">/${key}</button>`).join('')}
      </footer></section>`;
    const log = root.querySelector('.term-history');
    const inspect = root.querySelector('.term-inspect');
    const input = root.querySelector('input');
    const submit = root.querySelector('[type=submit]');
    const links = root.querySelectorAll('[data-panel]');

    function post(time, from, to, text) {
      const row = document.createElement('div');
      row.className = from === '你' ? 'term-letter term-mine' : 'term-letter';
      row.innerHTML = `<time>${time}</time><div>${person(from)}<span>→ ${crew[to]?.[0] ?? to}</span></div><p></p>`;
      row.lastElementChild.textContent = text;
      log.append(row);
    }
    mail.forEach(args => post(...args));

    function show(panel) {
      log.hidden = !!panel;
      inspect.hidden = !panel;
      inspect.innerHTML = panel ? panels[panel]() : '';
      inspect.scrollTop = 0;
      links[0].hidden = !panel;
      links.forEach(link => link.setAttribute('aria-pressed', String(link.dataset.panel === panel)));
      if (matchMedia('(pointer:fine)').matches) input.focus({ preventScroll: true });
    }
    links.forEach(link => link.onclick = () => show(link.dataset.panel));
    root.onkeydown = event => {
      if (event.key === 'Escape' && !event.isComposing && !inspect.hidden) show('');
    };
    input.oninput = () => { submit.disabled = !input.value.trim(); };
    root.querySelector('form').onsubmit = event => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      submit.disabled = true;
      if (text.startsWith('/') && Object.hasOwn(panels, text.slice(1))) return show(text.slice(1));
      show('');
      post('14:32', '你', 0, text);
      log.scrollTop = log.scrollHeight;
    };
    show('');
    log.scrollTop = log.scrollHeight;
  };
})();
