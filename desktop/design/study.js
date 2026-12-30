// An offline conversation, projected into the three room types from one message list.
(() => {
  const {icon: I, avatar, brandMark, mark} = art;
  const $ = selector => document.querySelector(selector);
  const popup = $('#popup');
  const compact = matchMedia('(max-width: 720px)');
  const overlay = matchMedia('(max-width: 1140px)');
  const escape = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const button = (action, html, cls='', label='') => `<button data-action="${action}" class="${cls}" ${label ? `aria-label="${label}" title="${label}"` : ''}>${html}</button>`;
  const tool = (action, icon, label, size=18) => button(action, I(icon, size), 'tool', label);
  const project = 'ridgeline';
  const task = '暮色山径详情页';
  const names = ['领队','界面','图表','验收'];
  const work = ['等待验收结果','已合并路线页','已接入海拔图','正在复核手机布局'];
  const instructions = ['协调工作，向你同步进度','把里程、爬升和用时放在路线图下方','按里程绘制海拔曲线，支持触摸查看','检查不同屏宽下的数据和交互'];
  const contextUse = [24, 47, 52, 61];
  const steps = [
    ['组建团队', ['邀请界面、图表和验收加入', '同步路线数据与验收范围']],
    ['修改了 2 个文件', ['Route.tsx · 接入路线数据和图表', 'route.css · 三列等宽排列']],
    ['绘制海拔图', ['读取了 65 个采样点', 'Elevation.tsx · 接入拖动读数', '核对累计爬升 860 m']],
    ['检查小屏布局', ['390 px · 三项读数同一行', '375 px · 三项读数同一行']],
  ];
  const messages = [
    {from:-1, to:[0], time:'14:28', text:'给「暮色山径」加一张海拔图，里程、爬升和用时也放上去。手机上要看得清。'},
    {from:0, to:[-1], time:'14:28', text:'界面和图表并行做，合并后再测手机布局。'},
    {from:0, to:[1,2,3], time:'14:29', text:'先用暮色山径的实测数据：12.8 公里，累计爬升 860 米，预计 5.5 小时。', brief:true},
    {from:2, to:[1], time:'14:30', text:'海拔图接好了，拖动曲线能看沿途海拔。'},
    {from:1, to:[3], time:'14:31', text:'路线页合好了，帮我看看小屏上这三个数字会不会挤。', preview:true},
    {from:3, to:[1], time:'14:32', text:'375 和 390 px 都能排成一行，再测 320 px。'},
  ];
  const archive = [
    ['首页图片优化','给首页减减重，照顾一下手机用户。','已把首屏照片转成 WebP，其余图片改用懒加载。首屏从 3.1 MB 降到 1.2 MB。'],
    ['整理徒步路线','把所有路线按难度和季节整理一下。','已按难度分成三组，补上了推荐月份。有两条冬季封闭的路线，已单独注明。'],
  ];
  const user = -1;
  const label = id => id === user ? '你' : names[id];
  const receiverNames = ids => ids.map(label).join('、');
  const roomNames = {team:'团队群聊', dm:'我的消息', ...names};
  const drafts = {};
  let room = 'team', pair = null, expanded = false, stopped = false;
  let folded = false, product = '', multi = null, historyIndex = -1;
  const memberRoom = () => typeof room === 'number';
  const draft = () => drafts[room] ??= {targets:[memberRoom() ? room : 0], text:'', images:[]};
  const hasDraft = key => Boolean(drafts[key]?.text || drafts[key]?.images.length || drafts[key]?.quote !== undefined);
  const archived = () => historyIndex >= 0;
  const wave = '<span class="wave" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
  const memberAvatar = (id, size=34) => button(`room:${id}`, avatar(id,size), 'identity', `查看${label(id)}的消息`);
  const closeTool = tool('dismiss','close','关闭');

  function sidebar() {
    const navRow = (key, glyph) => button(`room:${key}`, I(glyph,19) + roomNames[key] + (hasDraft(key) ? '<em>草稿</em>' : ''), 'entry' + (key === room && !archived() ? ' current' : ''));
    const members = names.map((name, i) => {
      const active = i === 3 && !stopped;
      const last = messages.findLast(m=>m.to.includes(i) || m.from === i);
      let hint = work[i];
      if (last?.from === user) hint = '你：' + escape(last.text || '[图片]');
      if (stopped && (i === 0 || i === 3)) hint = '已停止';
      if (hasDraft(i)) hint = '<em>草稿</em>';
      const status = active ? 'active' : i === 0 && !stopped ? 'waiting' : 'idle';
      return button(`room:${i}`, `<span class="portrait ${status}">${avatar(i,36)}</span><span><b>${name}</b><small>${hint}</small></span>`, 'member' + (room === i && !archived() ? ' current' : ''));
    }).join('');
    $('#sidebar').innerHTML = `
      <div class="brand">${brandMark}<strong>ClawMinions</strong>${tool('fold','side','收起侧栏',17)}</div>
      <div class="finder">${button('search', I('search',17) + '<span>搜索</span><kbd>Ctrl K</kbd>','search')}${tool('new','edit','新会话',19)}</div>
      <div class="channels">${navRow('dm','chat')}${navRow('team','group')}</div>
      <div class="crew-head">成员 <span>${names.length}</span>${tool('crew','tree','查看团队关系',17)}</div>
      <div class="people">${members}</div>
      <div class="bottom-links">
        ${button('diff', `${I('file',17)}文件变更<span class="count">3</span>`, 'entry')}
        ${button('history',I('history',18)+'会话历史','entry')}
        <div class="side-foot">${button('stats', I('stats',16)+'<span>18.6k tokens</span>', '', '查看统计账本')}${tool('more','more','更多操作',20)}</div>
      </div>`;
  }

  function header() {
    const heading = archived() ? escape(archive[historyIndex][0]) : roomNames[room];
    const crew = names.map((_,i) => avatar(i,24)).join('');
    return `<header class="top">
      ${compact.matches || folded ? tool('fold',compact.matches ? 'menu' : 'side','打开侧栏',20) : ''}
      <div class="headings">
        <h1 id="room-title">${memberRoom() && !archived() ? avatar(room,26) : ''}${heading}</h1>
        <div class="context">${I('folder',16)}${project}<span>/</span>${archived() ? '历史会话' : task}</div>
      </div>
      <div class="actions">${archived() ? button('back',I('back')+'返回','outline') : `
        ${folded || compact.matches ? tool('search','search','搜索消息',19) : ''}
        ${button('crew',crew,'stack','查看团队关系')}
        ${button('preview',`${I('panel',17)}<span>产物</span>`, 'outline' + (product ? ' shown' : ''), '查看产物')}`}
      </div>
    </header>`;
  }
  function preview() {
    return button('preview',`<span class="landscape">${mark}<span>Dusk Ridge</span></span>
      <span class="caption">${I('preview',16)}暮色山径<span>页面预览</span>${I('external',16)}</span>`, 'sample', '打开暮色山径预览');
  }
  function mail(m, index) {
    const mine = m.from === user;
    const receiver = receiverNames(m.to);
    const link = !mine && m.to.length === 1 && m.to[0] !== user;
    const route = link ? button(`pair:${index}`,`${I('arrow',14)}${receiver}`,'direction',`只看${label(m.from)}和${receiver}的往来`)
      : `<span class="direction">${I('arrow',14)}${receiver}</span>`;
    const quote = messages[m.quote];
    const reply = index >= 0 && !mine ? tool(`reply:${index}`,'reply',`引用${label(m.from)}的消息`,16) : '';
    const files = m.images?.map(img => `<img class="image" alt="已添加的图片" src="${img}">`).join('') || '';
    return `<article class="mail ${mine ? 'mine' : ''}" data-seq="${index}">
      ${mine ? '' : archived() ? avatar(0) : memberAvatar(m.from,36)}
      <div class="letter">
        <div class="byline"><b class="sender-${m.from}">${label(m.from)}</b>${route}<time>${m.time}</time>${reply}</div>
        <div class="copy">${quote ? `<blockquote>${label(quote.from)}：${escape(quote.text || '[图片]')}</blockquote>` : ''}${escape(m.text)}${files}</div>
        ${m.preview ? preview() : ''}
      </div>
    </article>`;
  }
  function includes(m) {
    const peers = [m.from, ...m.to];
    if (pair) return pair.includes(m.from) && m.to.some(id => pair.includes(id));
    if (room === 'team') return true;
    return peers.includes(room === 'dm' ? user : room);
  }
  function progress(id) {
    const [title, items] = steps[id];
    return `<details class="steps" ${expandedSteps.has(id) ? 'open' : ''}>
      <summary>${I('right',14)}${title}</summary>
      ${items.map(item=>`<div>${I('check',15)}${item}</div>`).join('')}
      ${id === 1 || id === 2 ? button('diff:'+ (id - 1),I('code',15)+'查看变更') : ''}
    </details>`;
  }
  const expandedSteps = new Set();
  function log() {
    if (archived()) {
      const [, request, result] = archive[historyIndex];
      return mail({from:user,to:[0],time:'10:12',text:request}, -1) + mail({from:0,to:[user],time:'10:15',text:result}, -1);
    }
    return messages.map((m,i) => {
      if (!includes(m)) return '';
      if (m.brief && !pair && room === 'team') {
        return button('brief',`${I('group',15)}领队邀请了 界面、图表、验收 ${I(expanded ? 'down' : 'right',14)}`, 'brief') + (expanded ? mail(m,i) : '');
      }
      const showSteps = room === m.from && (room !== 0 || m.brief);
      return (showSteps ? progress(room) : '') + mail(m,i);
    }).join('');
  }
  function composer() {
    const d = draft();
    const quote = messages[d.quote];
    const targets = d.targets.map(id => avatar(id,20)).join('');
    const to = d.targets.length === 1 ? label(d.targets[0]) : `${d.targets.length} 人`;
    return `<div class="writing">
      <div class="running">${stopped ? `<span>本轮已停止</span>${button('stop', I('play',15)+'继续')}` : `
        ${button('trace',wave+'验收正在检查 320 px 布局', '', '查看协作进展')}${tool('stop','stop','停止本轮工作',17)}`}
      </div>
      <div class="composer">
        ${quote ? `<div class="quote"><span>${label(quote.from)}：${escape(quote.text)}</span>${tool('unquote','close','取消引用',16)}</div>` : ''}
        ${d.images.length ? `<div class="previews">${d.images.map((url,i)=>button(`remove:${i}`,`<img src="${url}" alt="待发图片">${I('close',14)}`,'remove','移除图片')).join('')}</div>` : ''}
        <textarea id="draft" aria-label="输入消息" placeholder="输入消息…" rows="1"></textarea>
        <div class="controls">
          ${memberRoom() ? `<span class="fixed-to">${targets}发给${to}</span>` : button('to', `<span class="targets">${targets}</span>${to}${I('down',14)}`, 'to', '发给' + receiverNames(d.targets))}
          <span class="divider"></span>${tool('upload','paper','添加图片',19)}${memberRoom() ? '' : tool('to','at','指定收件人',19)}${tool('commands','slash','命令',19)}
          ${button('send', I('send',20), 'send', '发送消息')}
        </div>
      </div>
    </div>`;
  }
  function autosize() {
    const area = $('#draft');
    area.style.height = 'auto';
    area.style.height = `${area.scrollHeight}px`;
    $('#chat .send').disabled = !area.value.trim() && !draft().images.length;
  }
  function draw(bottom=false, focus=false) {
    const thread = $('#thread');
    const y = thread?.scrollTop || 0;
    const atEnd = !thread || thread.scrollHeight - thread.clientHeight - y < 12;
    $('#workspace').classList.toggle('folded',folded);
    sidebar();
    $('#chat').innerHTML = `${header()}
      ${pair ? button('all',`全部消息 ${I('right',14)} ${pair.map(label).join(' ↔ ')} ${I('close',15)}`,'filter','返回全部消息') : ''}
      <div id="thread"><div class="flow">${log()}</div></div>
      ${archived() ? button('back',I('back')+'返回当前会话','return') : composer()}`;
    if (!archived()) {
      const detail = $('.steps');
      if (detail) detail.ontoggle = () => {
        if (!detail.isConnected) return;
        if (detail.open) expandedSteps.add(room);
        else expandedSteps.delete(room);
      };
      const area = $('#draft');
      area.value = draft().text;
      autosize();
      area.oninput = () => {
        const d = draft();
        const hadDraft = hasDraft(room);
        const match = !memberRoom() && !d.directed && area.value.match(/^\s*@(\S+)\s+/);
        const id = match ? names.indexOf(match[1]) : -1;
        if (id >= 0) {
          d.text = area.value.slice(match[0].length);
          direct([id]);
          return;
        }
        d.text = area.value;
        autosize();
        if (hadDraft !== hasDraft(room)) sidebar();
      };
      if (focus) area.focus({preventScroll:true});
    }
    $('#thread').scrollTop = bottom || atEnd ? $('#thread').scrollHeight : y;
  }

  function panel(title, body, kind='') {
    popup.className = kind;
    popup.innerHTML = `<div class="panel-head"><b id="popup-title">${title}</b>${closeTool}</div>${body}`;
    if (!popup.open) popup.showModal();
    popup.scrollTop = 0;
  }
  function showTeam() {
    panel('团队关系', `<div class="org">${names.map((name,i) => button(`room:${i}`,`${avatar(i,32)}<span><b>${name}</b><small>${instructions[i]}</small></span>${I('right',16)}`, 'org-row')).join('')}</div>`);
  }
  function showStats() {
    panel('统计账本', `<div class="details"><div>本轮用量<strong>18.6k tokens</strong></div>
      ${names.map((n,i)=>`<div>${avatar(i,24)}${n}<small>上下文 ${contextUse[i]}%</small><span>${['5.1','6.2','4.5','2.8'][i]}k</span></div>`).join('')}</div>`);
  }
  function searchMessages() {
    panel('搜索',`<input class="query" placeholder="搜索成员或消息" aria-label="搜索成员或消息"><div id="results"></div>`);
    const query = $('.query');
    query.focus();
    query.oninput = () => {
      const text = query.value.trim().toLowerCase();
      const people = names.map((name,i)=>name.includes(text) ? button(`room:${i}`,avatar(i,24)+name,'option') : '').join('');
      const matches = messages.map((m,i)=> m.text.toLowerCase().includes(text) ? button(`result:${i}`,`<small>${label(m.from)} → ${receiverNames(m.to)}</small><span>${escape(m.text || '[图片]')}</span>`,'match') : '').reverse().join('');
      $('#results').innerHTML = people + matches || '<p>未找到相关消息</p>';
    };
    query.oninput();
  }
  function pickRecipients() {
    const title = '发给' + (multi ? ` ${multi.length} 人` : '');
    const ids = multi || draft().targets;
    panel(title,`${names.map((n,i)=>button(`target:${i}`,avatar(i,26)+n+(ids.includes(i) ? I('check',17) : ''),'option target')).join('')}
      ${multi ? button('confirm','确定收件人','confirm') : button('multi',I('group',17)+'多选','option')}`,'picker');
    if (multi) $('.confirm').disabled = multi.length === 0;
    popup.querySelectorAll('.target').forEach((target, i) => target.setAttribute('aria-pressed',ids.includes(i)));
  }
  const menuOption = (action,icon,title) => button(action, I(icon,18)+title, 'option');
  function showHistory() {
    panel('会话历史',menuOption('back','chat',task) + archive.map(([title],i)=>menuOption(`archive:${i}`,'history',escape(title))).join(''));
  }
  function newSession() {
    panel('新会话',`<div class="new-session"><span>${I('folder',16)}${project}</span>
      <textarea aria-label="新会话目标" rows="4" placeholder="告诉领队你想做什么…"></textarea>
      <small>离线演示，仅在本页创建会话记录。</small>${button('create','创建会话','confirm')}</div>`);
    const field = $('.new-session textarea');
    field.focus();
    field.oninput = () => { $('.confirm').disabled = !field.value.trim(); };
    field.oninput();
  }
  function recalculate() {
    const modal = Boolean(product && overlay.matches);
    $('#chat').inert = modal;
    $('#sidebar').inert = modal;
    $('#workspace').classList.toggle('over',modal);
  }
  function closeProduct() {
    if (!product) return;
    product = '';
    $('#product').hidden = true;
    $('#product').replaceChildren();
    recalculate();
    draw();
  }
  function openProduct(tab, file) {
    product = tab;
    $('#product').hidden = false;
    recalculate();
    draw();
    window.showProduct($('#product'), tab, closeProduct, stopped, file);
    if (overlay.matches && file === undefined) $('#product [aria-pressed=true]').focus({preventScroll:true});
  }
  function changeRoom(key) {
    historyIndex = -1;
    room = key;
    pair = null;
    draw(true);
  }
  function direct(ids) {
    draft().targets = ids;
    draft().directed = true;
    draw(false,true);
  }
  function submit() {
    const d = draft();
    if (!d.text.trim() && !d.images.length) return;
    messages.push({...d,from:user,to:d.targets,time:new Date().toTimeString().slice(0,5),text:d.text.trim()});
    delete drafts[room];
    pair = null;
    draw(true,true);
  }
  function addImages(list) {
    const images = Array.from(list).filter(file=>file.type.startsWith('image/'));
    if (!images.length) return;
    draft().images.push(...images.map(file => URL.createObjectURL(file)));
    draw(false,true);
  }
  function act(action, clicked) {
    const [op,key] = action.split(':');
    const i = Number(key);
    if (popup.open && !['multi','target','create','confirm'].includes(op)) popup.close();
    switch (op) {
      case 'fold':
        if (compact.matches) {
          panel(`${brandMark}ClawMinions`, `<div class="drawer">${$('#sidebar').innerHTML}</div>`, 'mobile-nav');
        } else { folded = !folded; draw(); }
        break;
      case 'room': changeRoom(Number.isInteger(i) ? i : key); break;
      case 'crew': showTeam(); break;
      case 'stats': showStats(); break;
      case 'history': showHistory(); break;
      case 'archive': closeProduct(); pair = null; historyIndex = i; draw(true); break;
      case 'back': historyIndex = -1; draw(true); break;
      case 'new': newSession(); break;
      case 'create': {
        const text = $('.new-session textarea').value.trim();
        if (!text) return;
        archive.unshift([text.slice(0,18), text, '离线演示没有连接模型，消息未发送。']);
        popup.close(); closeProduct(); historyIndex = 0; pair = null; draw(true); break;
      }
      case 'more': case 'commands':
        panel(op === 'more' ? '更多' : '快捷操作', menuOption('new','edit','新会话') + menuOption('history','history','会话历史') + menuOption('crew','tree','团队关系') + menuOption('diff','code','文件变更') + menuOption('stats','stats','统计账本') + '<a class="option" href="terminal.html">'+I('terminal')+'终端体验</a>');
        break;
      case 'search': searchMessages(); break;
      case 'result':
        expanded ||= Boolean(messages[i].brief);
        changeRoom('team');
        $(`[data-seq="${i}"]`).scrollIntoView({block:'center'});
        $(`[data-seq="${i}"]`).classList.add('found');
        break;
      case 'preview': case 'diff': case 'trace':
        if (product && clicked.closest('.actions')) closeProduct();
        else openProduct(op, key);
        break;
      case 'brief': expanded = !expanded; draw(); break;
      case 'pair': room = 'team'; pair = [messages[i].from,messages[i].to[0]]; draw(true); break;
      case 'all': pair = null; draw(true); break;
      case 'stop': {
        stopped = !stopped;
        if (product) openProduct($('#product [aria-pressed=true]').dataset.rpTab);
        else draw();
        break;
      }
      case 'reply': {
        const from = messages[i].from;
        if (memberRoom() && room !== from) changeRoom(from);
        draft().quote = i;
        direct([from]);
        break;
      }
      case 'unquote': delete draft().quote; draw(false,true); break;
      case 'to': multi = null; pickRecipients(); break;
      case 'multi': multi = [...draft().targets]; pickRecipients(); $('.target').focus(); break;
      case 'target':
        if (multi) {
          multi = multi.includes(i) ? multi.filter(id=>id!==i) : [...multi,i];
          pickRecipients();
          popup.querySelectorAll('.target')[i].focus();
        } else { popup.close(); direct([i]); }
        break;
      case 'confirm':
        if (multi?.length) { popup.close(); direct(multi); multi = null; }
        break;
      case 'upload': $('#upload').click(); break;
      case 'remove': URL.revokeObjectURL(draft().images.splice(i,1)[0]); draw(false,true); break;
      case 'send': submit(); break;
    }
  }
  $('#upload').onchange = e => { addImages(e.target.files); e.target.value = ''; };
  document.addEventListener('paste', e => {
    if (!popup.open && e.target.id === 'draft' && e.clipboardData.files.length) {
      e.preventDefault(); addImages(e.clipboardData.files);
    }
  });
  document.addEventListener('click', e => {
    const btn = e.target.closest('[data-action]');
    if (btn) act(btn.dataset.action, btn);
    else if (e.target === popup) {
      const rect = popup.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) popup.close();
    }
  });
  document.addEventListener('keydown', e => {
    if (e.isComposing || popup.open) return;
    if (e.key === 'Escape') {
      if (product) closeProduct();
      else if (pair) act('all');
      else if (archived()) act('back');
      else if (draft().quote !== undefined) act('unquote');
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault(); if (product && overlay.matches) closeProduct(); searchMessages();
    } else if (e.key === 'Enter' && !e.shiftKey && e.target.id === 'draft') {
      e.preventDefault(); submit();
    }
  });
  compact.onchange = () => { if (popup.classList.contains('mobile-nav')) popup.close(); draw(); };
  overlay.onchange = recalculate;
  draw(true);
  if (location.hash === '#preview') openProduct('preview');
})();
