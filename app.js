import { createZip, readZip } from './zip.js';

// ---------------------------------------------------------------- utilidades
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const pad = (n) => String(n).padStart(2, '0');
const hojeLocal = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const porOrdem = (a, b) => (a.ordem ?? 0) - (b.ordem ?? 0);
const fmtData = (d) => (d ? d.split('-').reverse().join('/') : '');
const slug = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w.-]+/g, '_').replace(/^_|_$/g, '') || 'vistoria';

const NIVEIS = ['Inexistente', 'Baixo', 'Médio', 'Alto', 'A confirmar'];
const nivelCls = (n) => 'n' + Math.max(0, NIVEIS.indexOf(n));
const SUGESTOES_RISCO = {
  Inexistente: ['Manifestação patológica em revestimento.', 'Manifestação patológica em forro.'],
  Baixo: ['Manifestação patológica em alvenaria.', 'Manifestação patológica em piso.', 'Manifestação patológica em alvenaria e piso sobre o solo.', 'Manifestação patológica em telhas.'],
  'Médio': ['Já manifestadas patologias que afetam a durabilidade da estrutura de concreto podendo, a longo prazo, comprometer a segurança.'],
  Alto: ['Manifestação patológica que compromete a segurança estrutural. Recomenda-se intervenção imediata.'],
  'A confirmar': ['Esta análise é condicionada à inspeção/prospecção ou análise do projeto estrutural.'],
};
const TITULOS = ['Fissuras em alvenaria', 'Fissuras em piso', 'Fissuras em revestimento', 'Fissuras em forro', 'Corrosão de armadura',
  'Manifestações diversas', 'Umidade / infiltração', 'Desplacamento do concreto', 'Corrosão em estrutura metálica', 'Muro perimetral'];

const tela = $('#tela');
let limpezas = [];
let urls = [];
const url = (blob) => { const u = URL.createObjectURL(blob); urls.push(u); return u; };

function aviso(msg, ms = 2600) {
  const a = $('#aviso');
  a.textContent = msg;
  a.classList.add('ver');
  clearTimeout(aviso.t);
  aviso.t = setTimeout(() => a.classList.remove('ver'), ms);
}
function titulo(t, voltarPara) {
  $('#titulo').textContent = t;
  document.title = t;
  const b = $('#voltar');
  b.hidden = !voltarPara;
  b.onclick = () => { location.hash = voltarPara; };
}
const indicador = (t) => { $('#salvo').textContent = t; };

// ---------------------------------------------------------------- IndexedDB
let _db;
function db() {
  if (_db) return Promise.resolve(_db);
  return new Promise((res, rej) => {
    const r = indexedDB.open('zmc-vistoria', 1);
    r.onupgradeneeded = () => { for (const s of ['obras', 'plantas', 'pontos', 'blobs']) r.result.createObjectStore(s, { keyPath: 'id' }); };
    r.onsuccess = () => res((_db = r.result));
    r.onerror = () => rej(r.error);
  });
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    let out;
    const r = fn(t.objectStore(store));
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('Falha ao gravar (armazenamento cheio?)'));
  });
}
const get = (s, id) => tx(s, 'readonly', (st) => st.get(id));
const put = (s, v) => tx(s, 'readwrite', (st) => st.put(v));
const del = (s, id) => tx(s, 'readwrite', (st) => st.delete(id));
const all = (s) => tx(s, 'readonly', (st) => st.getAll());
const plantasDa = async (obraId) => (await all('plantas')).filter((x) => x.obraId === obraId).sort(porOrdem);
const pontosDa = async (obraId) => (await all('pontos')).filter((x) => x.obraId === obraId).sort(porOrdem);
async function guardarBlob(blob) { const id = uid(); await put('blobs', { id, blob }); return id; }
async function lerBlob(id) { return id ? (await get('blobs', id))?.blob : null; }

async function apagarPonto(p) {
  for (const f of p.fotos || []) await del('blobs', f.blobId);
  if (p.croqui?.blobId) await del('blobs', p.croqui.blobId);
  await del('pontos', p.id);
}
async function apagarObra(id) {
  for (const p of await pontosDa(id)) await apagarPonto(p);
  for (const pl of await plantasDa(id)) { await del('blobs', pl.blobId); await del('plantas', pl.id); }
  const o = await get('obras', id);
  if (o?.sateliteBlobId) await del('blobs', o.sateliteBlobId);
  await del('obras', id);
}

// ---------------------------------------------------------------- gravação automática
let pendente = null;
let timer;
function agendar(fn) {
  pendente = fn;
  indicador('salvando…');
  clearTimeout(timer);
  timer = setTimeout(flush, 400);
}
async function flush() {
  clearTimeout(timer);
  const fn = pendente;
  pendente = null;
  if (fn) { await fn(); indicador('salvo ✓'); }
}
function vincular(obj, store, root) {
  $$('[data-campo]', root).forEach((el) => {
    el.addEventListener('input', () => {
      obj[el.dataset.campo] = el.value;
      agendar(() => put(store, obj));
    });
  });
}

// ---------------------------------------------------------------- ditado por voz
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
function pontuacao(t) {
  return t
    .replace(/\s*\bponto e v[íi]rgula\b/gi, ';')
    .replace(/\s*\bponto final\b/gi, '.')
    .replace(/\s*\bv[íi]rgula\b/gi, ',')
    .replace(/\s*\bdois pontos\b/gi, ':')
    .replace(/\s*\b(nova linha|novo par[áa]grafo)\b\s*/gi, '\n')
    .replace(/([.\n]\s*)(\p{Ll})/gu, (_, a, b) => a + b.toUpperCase());
}
function inserirDitado(el, t) {
  t = pontuacao(t.trim());
  if (!t) return;
  const v = el.value.replace(/[ \t]+$/, '');
  if (!v || /[.!?\n]$/.test(v)) t = t[0].toUpperCase() + t.slice(1);
  el.value = v + (v && !v.endsWith('\n') && !/^[,.;:]/.test(t) ? ' ' : '') + t;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
function ditar(btn) {
  const alvo = document.getElementById(btn.dataset.alvo);
  if (rec) { const atual = rec._btn; rec.stop(); if (atual === btn) return; }
  const r = new SR();
  r.lang = 'pt-BR';
  r.continuous = true;
  r.interimResults = false;
  r._btn = btn;
  r.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) inserirDitado(alvo, e.results[i][0].transcript);
  };
  r.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') aviso('Microfone bloqueado. Use o microfone do teclado.');
    else if (e.error !== 'no-speech' && e.error !== 'aborted') aviso('Ditado: ' + e.error);
  };
  r.onend = () => { btn.classList.remove('on'); if (rec === r) rec = null; };
  rec = r;
  btn.classList.add('on');
  try { r.start(); } catch { btn.classList.remove('on'); rec = null; }
}
function ligarMics(root) {
  $$('.mic', root).forEach((b) => { if (!SR) b.remove(); else b.onclick = () => ditar(b); });
}
const campoDitado = (id, campo, valor, ph = '', tag = 'textarea') =>
  `<div class="campo-ditado">${tag === 'textarea'
    ? `<textarea id="${id}" data-campo="${campo}" placeholder="${esc(ph)}">${esc(valor)}</textarea>`
    : `<input type="text" id="${id}" data-campo="${campo}" value="${esc(valor)}" placeholder="${esc(ph)}" style="padding-right:54px">`}
    <button type="button" class="mic" data-alvo="${id}" aria-label="Ditar">🎤</button></div>`;

// ---------------------------------------------------------------- imagens
async function comprimir(arquivo, max = 2000, q = 0.85) {
  const bmp = await createImageBitmap(arquivo);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  const cx = c.getContext('2d');
  cx.fillStyle = '#fff';
  cx.fillRect(0, 0, c.width, c.height);
  cx.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', q));
  const out = { blob, w: c.width, h: c.height };
  c.width = c.height = 0;
  return out;
}
async function pdfParaImagens(file) {
  const pdfjs = await import('./vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const base = file.name.replace(/\.pdf$/i, '');
  const out = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    aviso(`Convertendo ${base}: página ${i}/${pdf.numPages}…`, 60000);
    const pg = await pdf.getPage(i);
    const v1 = pg.getViewport({ scale: 1 });
    const vp = pg.getViewport({ scale: Math.min(5, 3500 / Math.max(v1.width, v1.height)) });
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width);
    c.height = Math.floor(vp.height);
    const cx = c.getContext('2d');
    cx.fillStyle = '#fff';
    cx.fillRect(0, 0, c.width, c.height);
    await pg.render({ canvasContext: cx, viewport: vp }).promise;
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
    out.push({ blob, w: c.width, h: c.height, nome: pdf.numPages > 1 ? `${base} - p${i}` : base });
    c.width = c.height = 0;
  }
  return out;
}

// ---------------------------------------------------------------- tela: lista de vistorias
async function vInicio() {
  titulo('ZMC Vistoria');
  const obras = (await all('obras')).sort((a, b) => (b.criado || 0) - (a.criado || 0));
  tela.innerHTML = `
    <h2>Vistorias neste aparelho</h2>
    ${obras.length ? `<ul class="lista">${obras.map((o) => `
      <li class="item" data-id="${o.id}"><div class="txt"><b>${esc(o.nome || '(sem nome)')}</b>
      <small>${esc(o.documento || '')}${o.data ? ' · ' + fmtData(o.data) : ''}</small></div><span>›</span></li>`).join('')}</ul>`
      : '<div class="vazio">Nenhuma vistoria ainda.<br>Crie uma nova ou importe um pacote preparado no escritório.</div>'}
    <p class="ajuda">${SR ? 'Ditado por voz disponível (botão 🎤).' : 'Para ditar, use o microfone do teclado do celular.'}</p>
    <div class="barra-fixa">
      <button class="btn sec" id="imp">Importar pacote</button>
      <button class="btn" id="nova">+ Nova vistoria</button>
    </div>
    <input type="file" id="fimp" accept=".zip,application/zip,application/x-zip-compressed">`;
  $$('.item', tela).forEach((li) => (li.onclick = () => (location.hash = '#/obra/' + li.dataset.id)));
  $('#nova').onclick = async () => {
    const o = { id: uid(), nome: '', documento: '', data: hojeLocal(), anamnese: '', observacoes: '', criado: Date.now() };
    await put('obras', o);
    location.hash = '#/obra/' + o.id;
  };
  $('#imp').onclick = () => $('#fimp').click();
  $('#fimp').onchange = async (e) => {
    const f = e.target.files[0];
    if (f) try { await importar(f); } catch (err) { console.error(err); aviso('Erro ao importar: ' + err.message, 5000); }
  };
}

// ---------------------------------------------------------------- tela: vistoria (obra)
async function vObra(id) {
  await flush();
  const o = await get('obras', id);
  if (!o) { location.hash = '#/'; return; }
  titulo(o.nome || 'Vistoria', '#/');
  const plantas = await plantasDa(id);
  const pontos = await pontosDa(id);
  const thumbs = {};
  for (const p of pontos) { const b = await lerBlob(p.croqui?.blobId || p.fotos?.[0]?.blobId); if (b) thumbs[p.id] = url(b); }
  const thumbsPl = {};
  for (const pl of plantas) { const b = await lerBlob(pl.blobId); if (b) thumbsPl[pl.id] = url(b); }
  const satBlob = await lerBlob(o.sateliteBlobId);
  const satUrl = satBlob ? url(satBlob) : null;

  tela.innerHTML = `
    <div class="cartao">
      <label>Empreendimento</label><input type="text" data-campo="nome" value="${esc(o.nome)}" placeholder="Ex.: Residência – Jorge e Julia">
      <div class="linha">
        <div class="cresce"><label>Nº do documento</label><input type="text" data-campo="documento" value="${esc(o.documento)}" placeholder="PT-00000-000-26-R0"></div>
        <div class="cresce"><label>Data da vistoria</label><input type="date" data-campo="data" value="${esc(o.data)}"></div>
      </div>
    </div>

    <h2>Endereço e localização</h2>
    <div class="cartao">
      <label>Endereço</label>
      ${campoDitado('endereco', 'endereco', o.endereco, 'Rua, número, bairro, cidade – UF', 'input')}
      <div class="linha" style="margin-top:8px">
        <button class="btn sec peq" id="geoBusca">📍 Localizar endereço</button>
        <button class="btn sec peq" id="geoGps">📌 Usar minha posição (GPS)</button>
      </div>
      <p class="ajuda" id="geoInfo">${o.geo ? `Ponto: ${o.geo.lat.toFixed(5)}, ${o.geo.lon.toFixed(5)}` : 'Localize o endereço ou use o GPS no local para gerar a imagem de satélite.'}</p>
      <div id="mapaBox" ${o.geo ? '' : 'hidden'}>
        <div id="mapa"><canvas width="1200" height="750"></canvas></div>
        <div class="linha" style="margin-top:6px">
          <button class="btn sec peq" id="zMenos" aria-label="Afastar">−</button>
          <button class="btn sec peq" id="zMais" aria-label="Aproximar">+</button>
          <span class="ajuda cresce">Arraste para enquadrar. A seta “LOCAL” marca o imóvel.</span>
        </div>
        <div class="linha" style="margin-top:6px"><button class="btn peq" id="salvarSat">Usar esta imagem no relatório</button></div>
      </div>
      <div id="satBox">${satUrl ? `<label>Imagem de satélite para o relatório</label><img class="croqui-prev" src="${satUrl}" alt="Imagem de satélite">` : ''}</div>
      <div class="linha" style="margin-top:6px">
        <button class="btn sec peq" id="satPropria">Usar imagem própria (print)</button>
        ${satUrl ? '<button class="btn perigo peq" id="satRemover">Remover imagem</button>' : ''}
      </div>
      <input type="file" id="fsat" accept="image/*">
    </div>

    <h2>Anamnese</h2>
    <div class="cartao">
      <label>Histórico e informações da visita <span class="dica">(ditado)</span></label>
      ${campoDitado('anamnese', 'anamnese', o.anamnese, 'Ano do projeto, reformas, relatos dos usuários…')}
      <label>Observações gerais <span class="dica">(ajudam a redigir diagnóstico e parecer)</span></label>
      ${campoDitado('observacoes', 'observacoes', o.observacoes, 'Impressões gerais, pontos que precisam de prospecção…')}
    </div>

    <h2>Plantas de referência (${plantas.length})</h2>
    ${plantas.length ? `<ul class="lista">${plantas.map((pl) => `
      <li class="item" style="cursor:default"><img class="mini" src="${thumbsPl[pl.id] || ''}" alt="">
        <div class="txt"><input type="text" value="${esc(pl.nome)}" data-planta="${pl.id}"></div>
        <button class="btn perigo peq" data-apagar-planta="${pl.id}" aria-label="Remover planta">🗑</button></li>`).join('')}</ul>`
      : '<div class="vazio">Adicione as plantas (imagem ou PDF) para marcar onde cada foto foi tirada.</div>'}
    <div class="linha"><button class="btn sec" id="addPl">+ Adicionar planta (imagem ou PDF)</button></div>
    <input type="file" id="fpl" accept="image/*,application/pdf" multiple>

    <h2>Pontos de inspeção (${pontos.length})</h2>
    ${pontos.length ? `<ul class="lista" id="pontos">${pontos.map((p, i) => `
      <li class="item" data-id="${p.id}">
        ${thumbs[p.id] ? `<img class="mini" src="${thumbs[p.id]}" alt="">` : '<div class="mini"></div>'}
        <div class="txt"><b>${i + 1}. ${esc(p.titulo || '(sem título)')}</b>
          <small>${esc(p.localizacao || 'sem localização')} · ${(p.fotos || []).length} foto(s)</small>
          ${p.riscoNivel ? `<br><span class="selo ${nivelCls(p.riscoNivel)}">Risco ${esc(p.riscoNivel)}</span>` : ''}</div>
        <div class="ordem"><button data-mover="-1" aria-label="Subir">▲</button><button data-mover="1" aria-label="Descer">▼</button></div>
      </li>`).join('')}</ul>` : '<div class="vazio">Nenhum ponto ainda. Toque em “+ Ponto” para começar.</div>'}

    <h2>Enviar</h2>
    <div class="cartao">
      <p class="ajuda" style="margin-top:0">Gera um pacote .zip com tudo (textos, fotos, croquis e plantas). Ele serve para gerar o relatório no PC e também como cópia de segurança.</p>
      <div class="linha">
        ${navigator.canShare ? '<button class="btn" id="compart">Compartilhar pacote</button>' : ''}
        <button class="btn sec" id="baixar">Baixar pacote</button>
      </div>
    </div>
    <div class="linha" style="margin-top:24px"><button class="btn perigo peq" id="apagarObra">Excluir esta vistoria do aparelho</button></div>

    <div class="barra-fixa"><button class="btn" id="novoPonto">+ Ponto</button></div>`;

  vincular(o, 'obras', tela);
  ligarMics(tela);
  ligarMapa(o);
  $('[data-campo=nome]').addEventListener('input', (e) => titulo(e.target.value || 'Vistoria', '#/'));

  $$('#pontos .item').forEach((li) => {
    li.onclick = (e) => {
      const m = e.target.closest('[data-mover]');
      if (m) { e.stopPropagation(); return moverPonto(li.dataset.id, +m.dataset.mover, pontos, id); }
      location.hash = '#/ponto/' + li.dataset.id;
    };
  });
  $$('[data-planta]').forEach((inp) => inp.addEventListener('input', async () => {
    const pl = plantas.find((x) => x.id === inp.dataset.planta);
    pl.nome = inp.value;
    agendar(() => put('plantas', pl));
  }));
  $$('[data-apagar-planta]').forEach((b) => (b.onclick = async () => {
    const pl = plantas.find((x) => x.id === b.dataset.apagarPlanta);
    const usos = pontos.filter((p) => p.croqui?.plantaId === pl.id).length;
    if (!confirm(`Remover a planta "${pl.nome}"?${usos ? `\n(${usos} croqui(s) já salvos continuam no relatório.)` : ''}`)) return;
    await del('blobs', pl.blobId);
    await del('plantas', pl.id);
    vObra(id);
  }));
  $('#addPl').onclick = () => $('#fpl').click();
  $('#fpl').onchange = async (e) => {
    const files = [...e.target.files];
    let ordem = plantas.length;
    try {
      for (const f of files) {
        const imgs = f.type === 'application/pdf' || /\.pdf$/i.test(f.name)
          ? await pdfParaImagens(f)
          : [{ ...(await comprimir(f, 4000, 0.9)), nome: f.name.replace(/\.[^.]+$/, '') }];
        for (const im of imgs) {
          await put('plantas', { id: uid(), obraId: id, nome: im.nome, blobId: await guardarBlob(im.blob), w: im.w, h: im.h, ordem: ordem++ });
        }
      }
      aviso('Planta(s) adicionada(s).');
    } catch (err) { console.error(err); aviso('Erro ao ler a planta: ' + err.message, 5000); }
    vObra(id);
  };
  $('#novoPonto').onclick = () => novoPonto(id);
  $('#baixar').onclick = () => exportar(id, false);
  if ($('#compart')) $('#compart').onclick = () => exportar(id, true);
  $('#apagarObra').onclick = async () => {
    if (!confirm('Excluir esta vistoria e todas as fotos DESTE APARELHO?\nIsso não pode ser desfeito. Exporte o pacote antes, se ainda não exportou.')) return;
    await apagarObra(id);
    location.hash = '#/';
  };
}

// ---------------------------------------------------------------- endereço e imagem de satélite
const TILE_URL = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
const SAT_FONTE = 'Esri, Maxar, Earthstar Geographics';
const mundo = (z) => 256 * 2 ** z;
const lon2px = (lon, z) => ((lon + 180) / 360) * mundo(z);
const lat2px = (lat, z) => { const r = (lat * Math.PI) / 180; return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * mundo(z); };
const px2lon = (x, z) => (x / mundo(z)) * 360 - 180;
const px2lat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / mundo(z)))) * 180) / Math.PI;

function ligarMapa(o) {
  const box = $('#mapaBox');
  const cv = $('#mapa canvas');
  const cx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  const tiles = new Map();
  let pendenteDesenho = false;

  const z = () => o.geo.z;
  const centro = () => ({ x: lon2px(o.geo.clon, z()), y: lat2px(o.geo.clat, z()) });

  function desenhar() {
    pendenteDesenho = false;
    if (!o.geo) return;
    const c = centro();
    const x0 = c.x - W / 2, y0 = c.y - H / 2;
    cx.fillStyle = '#c9ced6';
    cx.fillRect(0, 0, W, H);
    for (let tx = Math.floor(x0 / 256); tx <= Math.floor((x0 + W) / 256); tx++) {
      for (let ty = Math.floor(y0 / 256); ty <= Math.floor((y0 + H) / 256); ty++) {
        const k = `${z()}/${tx}/${ty}`;
        let im = tiles.get(k);
        if (!im) {
          im = new Image();
          im.crossOrigin = 'anonymous';
          im.onload = () => { if (!pendenteDesenho) { pendenteDesenho = true; requestAnimationFrame(desenhar); } };
          im.src = TILE_URL(z(), tx, ty);
          tiles.set(k, im);
        }
        if (im.complete && im.naturalWidth) cx.drawImage(im, tx * 256 - x0, ty * 256 - y0);
      }
    }
    // marcação "LOCAL" com seta vermelha apontando o imóvel
    const px = lon2px(o.geo.lon, z()) - x0, py = lat2px(o.geo.lat, z()) - y0;
    cx.lineJoin = 'round';
    cx.fillStyle = '#e00000';
    cx.strokeStyle = '#fff';
    cx.lineWidth = 3;
    cx.beginPath();
    cx.moveTo(px, py);
    cx.lineTo(px - 22, py - 26);
    cx.lineTo(px - 9, py - 26);
    cx.lineTo(px - 9, py - 52);
    cx.lineTo(px + 9, py - 52);
    cx.lineTo(px + 9, py - 26);
    cx.lineTo(px + 22, py - 26);
    cx.closePath();
    cx.fill();
    cx.stroke();
    cx.font = 'bold 26px sans-serif';
    const lw = cx.measureText('LOCAL').width + 24;
    cx.fillStyle = '#fff';
    cx.strokeStyle = '#e00000';
    cx.lineWidth = 4;
    cx.beginPath();
    cx.roundRect(px - lw / 2, py - 96, lw, 42, 6);
    cx.fill();
    cx.stroke();
    cx.fillStyle = '#e00000';
    cx.textAlign = 'center';
    cx.fillText('LOCAL', px, py - 66);
    cx.textAlign = 'start';
    // escala gráfica
    const mpp = (156543.03392 * Math.cos((o.geo.clat * Math.PI) / 180)) / 2 ** z();
    const metros = [20, 50, 100, 200, 500, 1000].find((m) => m / mpp > 140) || 1000;
    const bar = metros / mpp;
    cx.fillStyle = 'rgba(255,255,255,.85)';
    cx.fillRect(16, H - 58, bar + 24, 42);
    cx.fillStyle = '#000';
    cx.fillRect(28, H - 28, bar, 6);
    cx.font = 'bold 22px sans-serif';
    cx.fillText(`${metros} m`, 28, H - 36);
    // fonte
    cx.font = '18px sans-serif';
    const t = 'Imagem: ' + SAT_FONTE;
    const tw = cx.measureText(t).width;
    cx.fillStyle = 'rgba(0,0,0,.55)';
    cx.fillRect(W - tw - 20, H - 30, tw + 20, 30);
    cx.fillStyle = '#fff';
    cx.fillText(t, W - tw - 10, H - 9);
  }

  const salvarGeo = () => agendar(() => put('obras', o));
  function definirPonto(lat, lon, info) {
    o.geo = { lat, lon, clat: lat, clon: lon, z: 18 };
    salvarGeo();
    box.hidden = false;
    $('#geoInfo').textContent = info;
    desenhar();
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  $('#geoBusca').onclick = async () => {
    const q = ($('#endereco').value || '').trim();
    if (!q) { aviso('Digite o endereço primeiro.'); return; }
    aviso('Buscando endereço…', 15000);
    try {
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=br&accept-language=pt-BR&q=' + encodeURIComponent(q));
      const js = await r.json();
      if (!js.length) { aviso('Endereço não encontrado. Tente só rua, número e cidade, ou use o GPS no local.', 6000); return; }
      aviso('Endereço localizado.');
      definirPonto(+js[0].lat, +js[0].lon, 'Encontrado: ' + js[0].display_name + ' — confira a seta; arraste o mapa se precisar.');
    } catch { aviso('Sem internet para buscar o endereço.', 5000); }
  };
  $('#geoGps').onclick = () => {
    if (!navigator.geolocation) { aviso('GPS indisponível neste navegador.'); return; }
    aviso('Obtendo posição…', 20000);
    navigator.geolocation.getCurrentPosition(
      (p) => { aviso('Posição obtida.'); definirPonto(p.coords.latitude, p.coords.longitude, `Posição do GPS (precisão de ~${Math.round(p.coords.accuracy)} m).`); },
      (e) => aviso('Não foi possível obter a posição: ' + e.message, 5000),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 },
    );
  };
  const mudarZoom = (d) => { if (!o.geo) return; o.geo.z = Math.max(14, Math.min(19, o.geo.z + d)); salvarGeo(); desenhar(); };
  $('#zMenos').onclick = () => mudarZoom(-1);
  $('#zMais').onclick = () => mudarZoom(1);

  let arr = null;
  cv.addEventListener('pointerdown', (e) => { cv.setPointerCapture(e.pointerId); const c = centro(); arr = { x: e.clientX, y: e.clientY, c }; });
  cv.addEventListener('pointermove', (e) => {
    if (!arr) return;
    const k = W / cv.getBoundingClientRect().width;
    o.geo.clon = px2lon(arr.c.x - (e.clientX - arr.x) * k, z());
    o.geo.clat = px2lat(arr.c.y - (e.clientY - arr.y) * k, z());
    desenhar();
  });
  const fim = () => { if (arr) { arr = null; salvarGeo(); } };
  cv.addEventListener('pointerup', fim);
  cv.addEventListener('pointercancel', fim);

  async function guardarSatelite(blob, fonte) {
    const antigo = o.sateliteBlobId;
    o.sateliteBlobId = await guardarBlob(blob);
    o.sateliteFonte = fonte;
    pendente = null;
    await put('obras', o);
    if (antigo) await del('blobs', antigo);
    vObra(o.id);
  }
  $('#salvarSat').onclick = async () => {
    const faltando = [...tiles.values()].some((im) => !im.complete);
    if (faltando && !confirm('Algumas partes da imagem ainda estão carregando. Salvar assim mesmo?')) return;
    try {
      const blob = await new Promise((res, rej) => { try { cv.toBlob((b) => (b ? res(b) : rej(new Error('vazio'))), 'image/jpeg', 0.9); } catch (err) { rej(err); } });
      await guardarSatelite(blob, SAT_FONTE);
      aviso('Imagem de satélite salva.');
    } catch (err) { console.error(err); aviso('Não foi possível salvar a imagem: ' + err.message, 5000); }
  };
  $('#satPropria').onclick = () => $('#fsat').click();
  $('#fsat').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const { blob } = await comprimir(f, 2000, 0.88);
    await guardarSatelite(blob, 'google maps');
    aviso('Imagem salva.');
  };
  if ($('#satRemover')) $('#satRemover').onclick = async () => {
    if (!confirm('Remover a imagem de localização?')) return;
    await del('blobs', o.sateliteBlobId);
    o.sateliteBlobId = null;
    pendente = null;
    await put('obras', o);
    vObra(o.id);
  };

  if (o.geo) desenhar();
}

async function moverPonto(pid, dir, pontos, obraId) {
  const i = pontos.findIndex((p) => p.id === pid);
  const j = i + dir;
  if (j < 0 || j >= pontos.length) return;
  [pontos[i], pontos[j]] = [pontos[j], pontos[i]];
  for (let k = 0; k < pontos.length; k++) { pontos[k].ordem = k; await put('pontos', pontos[k]); }
  vObra(obraId);
}

async function novoPonto(obraId) {
  await flush();
  const pontos = await pontosDa(obraId);
  const p = { id: uid(), obraId, ordem: pontos.length ? Math.max(...pontos.map((x) => x.ordem ?? 0)) + 1 : 0,
    titulo: '', localizacao: '', croqui: null, fotos: [], comentario: '', riscoNivel: '', riscoTexto: '', acao: '', criado: Date.now() };
  await put('pontos', p);
  location.hash = '#/ponto/' + p.id;
}

// ---------------------------------------------------------------- tela: ponto de inspeção
async function vPonto(pid) {
  await flush();
  const p = await get('pontos', pid);
  if (!p) { location.hash = '#/'; return; }
  const pontos = await pontosDa(p.obraId);
  const n = pontos.findIndex((x) => x.id === pid) + 1;
  titulo(`Ponto ${n}`, '#/obra/' + p.obraId);
  const croquiUrl = p.croqui?.blobId ? url(await lerBlob(p.croqui.blobId)) : null;

  tela.innerHTML = `
    <div class="cartao">
      <label>Título da figura <span class="dica">(ex.: Fissuras em alvenaria)</span></label>
      <input type="text" data-campo="titulo" value="${esc(p.titulo)}" list="titulos" placeholder="Manifestação observada">
      <datalist id="titulos">${TITULOS.map((t) => `<option value="${esc(t)}">`).join('')}</datalist>
      <label>Localização</label>
      ${campoDitado('loc', 'localizacao', p.localizacao, 'Ex.: Casa de máquinas sob a piscina', 'input')}
    </div>

    <h2>1 · Local na planta</h2>
    <div class="cartao">
      ${croquiUrl ? `<img class="croqui-prev" src="${croquiUrl}" alt="Croqui">` : '<div class="vazio">Sem marcação na planta.</div>'}
      <div class="linha" style="margin-top:8px"><a class="btn sec" href="#/croqui/${p.id}">${croquiUrl ? 'Editar marcação' : 'Marcar na planta'}</a>
      ${croquiUrl ? '<button class="btn perigo peq" id="tirarCroqui">Remover</button>' : ''}</div>
    </div>

    <h2>2 · Fotos (${p.fotos.length})</h2>
    <div class="fotos" id="fotos"></div>
    <div class="linha" style="margin-top:8px">
      <button class="btn" id="cam">📷 Tirar foto</button>
      <button class="btn sec" id="gal">🖼 Da galeria</button>
    </div>
    <p class="ajuda">Fotos tiradas pelo 📷 também ficam salvas em resolução original na pasta Downloads do celular.</p>
    <input type="file" id="fcam" accept="image/*" capture="environment">
    <input type="file" id="fgal" accept="image/*" multiple>

    <h2>3 · Comentário</h2>
    ${campoDitado('com', 'comentario', p.comentario, 'Descrição e causa provável da manifestação…')}

    <h2>4 · Risco</h2>
    <div class="niveis" id="niveis">${NIVEIS.map((nv) => `<button type="button" data-nivel="${esc(nv)}" class="${p.riscoNivel === nv ? 'on' : ''}">${esc(nv)}</button>`).join('')}</div>
    <label>Complemento do risco</label>
    ${campoDitado('risco', 'riscoTexto', p.riscoTexto, 'Ex.: Manifestação patológica em alvenaria.')}
    <div class="chips" id="chips"></div>

    <h2>5 · Ação recomendada</h2>
    ${campoDitado('acao', 'acao', p.acao, 'Recomenda-se…')}

    <div class="linha" style="margin-top:24px"><button class="btn perigo peq" id="apagar">Excluir este ponto</button></div>
    <div class="barra-fixa">
      <a class="btn sec" href="#/obra/${p.obraId}">Concluir</a>
      <button class="btn" id="proximo">Próximo ponto +</button>
    </div>`;

  vincular(p, 'pontos', tela);
  ligarMics(tela);

  const desenharFotos = () => {
    const box = $('#fotos');
    if (!p.fotos.length) { box.innerHTML = '<div class="vazio" style="grid-column:1/-1">Nenhuma foto.</div>'; return; }
    box.innerHTML = p.fotos.map((f, i) => `
      <div class="foto" data-i="${i}"><img data-blob="${f.blobId}" alt="Foto ${i + 1}">
        <input type="text" value="${esc(f.legenda)}" placeholder="Legenda (opcional)" data-legenda="${i}">
        <div class="acoes"><button data-a="-1" aria-label="Mover para trás">◀</button><button data-a="x" aria-label="Excluir foto">🗑</button><button data-a="1" aria-label="Mover para frente">▶</button></div>
      </div>`).join('');
    $$('img[data-blob]', box).forEach(async (im) => { const b = await lerBlob(im.dataset.blob); if (b) im.src = url(b); });
    $$('[data-legenda]', box).forEach((inp) => inp.addEventListener('input', () => {
      p.fotos[+inp.dataset.legenda].legenda = inp.value;
      agendar(() => put('pontos', p));
    }));
    $$('[data-a]', box).forEach((b) => (b.onclick = async () => {
      const i = +b.closest('.foto').dataset.i;
      if (b.dataset.a === 'x') {
        if (!confirm('Excluir esta foto?')) return;
        const [f] = p.fotos.splice(i, 1);
        await del('blobs', f.blobId);
      } else {
        const j = i + +b.dataset.a;
        if (j < 0 || j >= p.fotos.length) return;
        [p.fotos[i], p.fotos[j]] = [p.fotos[j], p.fotos[i]];
      }
      await flush();
      await put('pontos', p);
      desenharFotos();
      $$('h2')[1].textContent = `2 · Fotos (${p.fotos.length})`;
    }));
  };
  desenharFotos();

  const addFotos = async (files) => {
    let k = 0;
    for (const f of files) {
      aviso(`Processando foto ${++k}/${files.length}…`, 30000);
      const { blob } = await comprimir(f, 2000, 0.85);
      p.fotos.push({ blobId: await guardarBlob(blob), legenda: '' });
    }
    await flush();
    await put('pontos', p);
    aviso(`${files.length} foto(s) adicionada(s).`);
    desenharFotos();
    $$('h2')[1].textContent = `2 · Fotos (${p.fotos.length})`;
  };
  $('#cam').onclick = () => $('#fcam').click();
  $('#gal').onclick = () => $('#fgal').click();
  for (const sel of ['#fcam', '#fgal']) {
    $(sel).onchange = async (e) => {
      const files = [...e.target.files];
      e.target.value = '';
      if (!files.length) return;
      // foto da câmera: guarda o ARQUIVO ORIGINAL (resolução total, com EXIF) na pasta Downloads
      if (sel === '#fcam') files.forEach((f) => salvarOriginal(f, n));
      try { await addFotos(files); } catch (err) { console.error(err); aviso('Erro na foto: ' + err.message, 5000); }
      if (sel === '#fcam') aviso('Foto adicionada. Original salvo em Downloads.', 3500);
    };
  }
  const obraDoPonto = await get('obras', p.obraId);
  function salvarOriginal(file, numPonto) {
    const d = new Date();
    const carimbo = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const ext = (file.name.match(/\.[a-z0-9]+$/i) || ['.jpg'])[0];
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = `${slug(obraDoPonto?.documento || obraDoPonto?.nome || 'vistoria')}_P${pad(numPonto)}_${carimbo}${ext}`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  const desenharChips = () => {
    $$('#niveis button').forEach((b) => b.classList.toggle('on', b.dataset.nivel === p.riscoNivel));
    const sug = SUGESTOES_RISCO[p.riscoNivel] || [];
    $('#chips').innerHTML = sug.map((s) => `<button type="button">${esc(s)}</button>`).join('');
    $$('#chips button').forEach((b) => (b.onclick = () => {
      const t = $('#risco');
      t.value = b.textContent;
      t.dispatchEvent(new Event('input', { bubbles: true }));
    }));
  };
  $$('#niveis button').forEach((b) => (b.onclick = () => {
    p.riscoNivel = p.riscoNivel === b.dataset.nivel ? '' : b.dataset.nivel;
    agendar(() => put('pontos', p));
    desenharChips();
  }));
  desenharChips();

  if ($('#tirarCroqui')) $('#tirarCroqui').onclick = async () => {
    if (!confirm('Remover a marcação na planta deste ponto?')) return;
    await del('blobs', p.croqui.blobId);
    p.croqui = null;
    await flush();
    await put('pontos', p);
    vPonto(pid);
  };
  $('#apagar').onclick = async () => {
    if (!confirm('Excluir este ponto e suas fotos?')) return;
    pendente = null;
    await apagarPonto(p);
    location.hash = '#/obra/' + p.obraId;
  };
  $('#proximo').onclick = () => novoPonto(p.obraId);
}

// ---------------------------------------------------------------- tela: marcação na planta (croqui)
async function vCroqui(pid) {
  await flush();
  const p = await get('pontos', pid);
  if (!p) { location.hash = '#/'; return; }
  const obra = await get('obras', p.obraId);
  const plantas = await plantasDa(p.obraId);
  titulo('Marcar na planta', '#/ponto/' + pid);
  if (!plantas.length) {
    tela.innerHTML = `<div class="vazio">Nenhuma planta cadastrada nesta vistoria.<br><br><a class="btn" href="#/obra/${obra.id}">Adicionar plantas</a></div>`;
    return;
  }
  const temPlanta = (id) => plantas.some((x) => x.id === id);
  const c = p.croqui && temPlanta(p.croqui.plantaId)
    ? { ...p.croqui, setas: [...(p.croqui.setas || [])] }
    : { plantaId: temPlanta(obra.ultimaPlanta) ? obra.ultimaPlanta : plantas[0].id, rect: null, setas: [] };

  tela.innerHTML = `
    <label style="margin-top:0">Planta</label>
    <select id="selPl">${plantas.map((x) => `<option value="${x.id}" ${x.id === c.plantaId ? 'selected' : ''}>${esc(x.nome)}</option>`).join('')}</select>
    <div class="linha" style="margin:10px 0">
      <div class="modo cresce"><button data-m="mover">✋ Mover / zoom</button><button data-m="seta">➚ Desenhar seta</button></div>
      <button class="btn sec peq" id="desf" aria-label="Desfazer seta">↶</button>
      <button class="btn sec peq" id="limp">Limpar</button>
    </div>
    <div id="visor"><canvas></canvas></div>
    <p class="ajuda">Enquadre a região com dois dedos (pinça) ou no modo “Mover”. No modo “Seta”, arraste da posição do observador em direção ao local inspecionado — a ponta fica onde você solta. <b>O que aparece no quadro é o que vai para o relatório.</b></p>
    <div class="barra-fixa"><a class="btn sec" href="#/ponto/${pid}">Cancelar</a><button class="btn" id="salvar">Salvar marcação</button></div>`;

  const canvas = $('#visor canvas');
  const ctx = canvas.getContext('2d');
  const LW = 4;
  let img, iw, ih, W, H, dpr;
  let vx = 0, vy = 0, s = 1, sMin = 0.01;
  let modo = c.setas.length ? 'mover' : 'seta';
  let temp = null;

  const setModo = (m) => { modo = m; $$('.modo button').forEach((b) => b.classList.toggle('on', b.dataset.m === m)); };
  setModo(modo);
  $$('.modo button').forEach((b) => (b.onclick = () => setModo(b.dataset.m)));

  function seta(cx, x1, y1, x2, y2, lw) {
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const hl = lw * 4.5;
    cx.strokeStyle = cx.fillStyle = '#e00000';
    cx.lineWidth = lw;
    cx.lineCap = 'round';
    cx.beginPath();
    cx.moveTo(x1, y1);
    cx.lineTo(x2 - Math.cos(ang) * hl * 0.7, y2 - Math.sin(ang) * hl * 0.7);
    cx.stroke();
    cx.beginPath();
    cx.moveTo(x2, y2);
    cx.lineTo(x2 - hl * Math.cos(ang - 0.42), y2 - hl * Math.sin(ang - 0.42));
    cx.lineTo(x2 - hl * Math.cos(ang + 0.42), y2 - hl * Math.sin(ang + 0.42));
    cx.closePath();
    cx.fill();
  }
  function desenharEm(cx, w, h, ox, oy, sc, lw) {
    cx.fillStyle = '#fff';
    cx.fillRect(0, 0, w, h);
    cx.imageSmoothingQuality = 'high';
    if (img) cx.drawImage(img, -ox * sc, -oy * sc, iw * sc, ih * sc);
    for (const a of temp ? [...c.setas, temp] : c.setas) seta(cx, (a.x1 - ox) * sc, (a.y1 - oy) * sc, (a.x2 - ox) * sc, (a.y2 - oy) * sc, lw);
  }
  const desenhar = () => { ctx.setTransform(dpr, 0, 0, dpr, 0, 0); desenharEm(ctx, W, H, vx, vy, s, LW); };
  function medir() {
    const r = canvas.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    W = r.width; H = r.height;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  function enquadrar(r) { s = Math.min(W / r.w, H / r.h); vx = r.x + r.w / 2 - W / (2 * s); vy = r.y + r.h / 2 - H / (2 * s); }
  const regiao = () => ({ x: vx, y: vy, w: W / s, h: H / s });
  const paraImg = (x, y) => ({ x: vx + x / s, y: vy + y / s });

  async function carregar(plId, rect) {
    const pl = plantas.find((x) => x.id === plId);
    img?.close?.();
    img = await createImageBitmap(await lerBlob(pl.blobId));
    iw = img.width; ih = img.height;
    medir();
    enquadrar({ x: 0, y: 0, w: iw, h: ih });
    sMin = s * 0.5;
    if (rect) enquadrar(rect);
    desenhar();
  }
  await carregar(c.plantaId, c.rect);

  $('#selPl').onchange = async (e) => {
    if (c.setas.length && !confirm('Trocar de planta apaga as setas desenhadas. Continuar?')) { e.target.value = c.plantaId; return; }
    c.plantaId = e.target.value;
    c.setas = [];
    await carregar(c.plantaId, null);
  };
  $('#desf').onclick = () => { c.setas.pop(); desenhar(); };
  $('#limp').onclick = () => { c.setas = []; desenhar(); };

  // gestos: 1 dedo = mover ou seta; 2 dedos = pinça (zoom)
  const dedos = new Map();
  let pinca = null, arrasto = null;
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const meio = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const limitar = (v) => Math.max(sMin, Math.min(12, v));

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    dedos.set(e.pointerId, pos(e));
    if (dedos.size === 2) {
      temp = null; arrasto = null;
      const [a, b] = [...dedos.values()];
      pinca = { d: dist(a, b), m: meio(a, b), s, vx, vy };
    } else if (dedos.size === 1) {
      const q = pos(e);
      if (modo === 'seta') { const i = paraImg(q.x, q.y); temp = { x1: i.x, y1: i.y, x2: i.x, y2: i.y }; }
      else arrasto = { ...q, vx, vy };
    }
    desenhar();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dedos.has(e.pointerId)) return;
    dedos.set(e.pointerId, pos(e));
    if (pinca && dedos.size >= 2) {
      const [a, b] = [...dedos.values()];
      const ix = pinca.vx + pinca.m.x / pinca.s, iy = pinca.vy + pinca.m.y / pinca.s;
      const m = meio(a, b);
      s = limitar(pinca.s * dist(a, b) / pinca.d);
      vx = ix - m.x / s; vy = iy - m.y / s;
    } else if (arrasto) {
      const q = pos(e);
      vx = arrasto.vx - (q.x - arrasto.x) / s;
      vy = arrasto.vy - (q.y - arrasto.y) / s;
    } else if (temp) {
      const q = pos(e);
      const i = paraImg(q.x, q.y);
      temp.x2 = i.x; temp.y2 = i.y;
    }
    desenhar();
  });
  const soltar = (e) => {
    dedos.delete(e.pointerId);
    if (temp && dedos.size === 0) {
      if (Math.hypot(temp.x2 - temp.x1, temp.y2 - temp.y1) * s > 14) c.setas.push(temp);
      temp = null;
    }
    if (dedos.size < 2) pinca = null;
    if (dedos.size === 0) arrasto = null;
    desenhar();
  };
  canvas.addEventListener('pointerup', soltar);
  canvas.addEventListener('pointercancel', soltar);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const q = pos(e);
    const i = paraImg(q.x, q.y);
    s = limitar(s * Math.exp(-e.deltaY * 0.0015));
    vx = i.x - q.x / s; vy = i.y - q.y / s;
    desenhar();
  }, { passive: false });
  const aoRedimensionar = () => { const r = regiao(); medir(); enquadrar(r); desenhar(); };
  window.addEventListener('resize', aoRedimensionar);
  limpezas.push(() => { window.removeEventListener('resize', aoRedimensionar); img?.close?.(); });

  $('#salvar').onclick = async () => {
    temp = null;
    const OW = 1400, OH = 1050;
    const k = OW / W;
    const oc = document.createElement('canvas');
    oc.width = OW; oc.height = OH;
    desenharEm(oc.getContext('2d'), OW, OH, vx, vy, s * k, LW * k);
    const blob = await new Promise((r) => oc.toBlob(r, 'image/jpeg', 0.9));
    const antigo = p.croqui?.blobId;
    c.blobId = await guardarBlob(blob);
    c.rect = regiao();
    const atual = await get('pontos', pid); // pega textos possivelmente editados
    atual.croqui = { plantaId: c.plantaId, rect: c.rect, setas: c.setas, blobId: c.blobId };
    await put('pontos', atual);
    if (antigo) await del('blobs', antigo);
    obra.ultimaPlanta = c.plantaId;
    await put('obras', obra);
    aviso('Marcação salva.');
    location.hash = '#/ponto/' + pid;
  };
}

// ---------------------------------------------------------------- exportar / importar
async function exportar(obraId, compartilhar) {
  await flush();
  aviso('Montando pacote…', 60000);
  try {
    const o = await get('obras', obraId);
    const plantas = await plantasDa(obraId);
    const pontos = await pontosDa(obraId);
    const entries = [];
    const json = {
      formato: 'zmc-vistoria/1',
      exportado: new Date().toISOString(),
      obra: { id: o.id, nome: o.nome, documento: o.documento, data: o.data, endereco: o.endereco || '', geo: o.geo || null,
        satelite: null, sateliteFonte: o.sateliteFonte || '',
        anamnese: o.anamnese, observacoes: o.observacoes, ultimaPlanta: o.ultimaPlanta },
      plantas: [],
      pontos: [],
    };
    const sat = await lerBlob(o.sateliteBlobId);
    if (sat) { json.obra.satelite = 'identificacao/localizacao.jpg'; entries.push({ name: json.obra.satelite, data: sat }); }
    for (const [i, pl] of plantas.entries()) {
      const arq = `plantas/planta_${pad(i + 1)}.jpg`;
      entries.push({ name: arq, data: await lerBlob(pl.blobId) });
      json.plantas.push({ id: pl.id, nome: pl.nome, arquivo: arq, w: pl.w, h: pl.h });
    }
    for (const [i, p] of pontos.entries()) {
      const n = pad(i + 1);
      const item = {
        id: p.id, numero: i + 1, titulo: p.titulo, localizacao: p.localizacao,
        comentario: p.comentario, risco: { nivel: p.riscoNivel, texto: p.riscoTexto }, acao: p.acao,
        croqui: null, fotos: [],
      };
      if (p.croqui?.blobId) {
        const arq = `croquis/ponto_${n}.jpg`;
        entries.push({ name: arq, data: await lerBlob(p.croqui.blobId) });
        item.croqui = { arquivo: arq, plantaId: p.croqui.plantaId, rect: p.croqui.rect, setas: p.croqui.setas };
      }
      for (const [j, f] of (p.fotos || []).entries()) {
        const arq = `fotos/ponto_${n}_foto_${pad(j + 1)}.jpg`;
        entries.push({ name: arq, data: await lerBlob(f.blobId) });
        item.fotos.push({ arquivo: arq, legenda: f.legenda });
      }
      json.pontos.push(item);
    }
    entries.unshift({ name: 'vistoria.json', data: JSON.stringify(json, null, 2) });
    const zip = await createZip(entries);
    const nome = `${slug(o.documento || o.nome)}_vistoria_${(o.data || '').replace(/-/g, '')}.zip`;
    const file = new File([zip], nome, { type: 'application/zip' });
    const mb = (zip.size / 1048576).toFixed(1);
    const baixar = () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = nome;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 120000);
      aviso(`Pacote salvo em Downloads: ${nome} (${mb} MB)`, 6000);
    };
    if (!compartilhar) { baixar(); return; }
    // O Android só abre "Compartilhar" logo após um toque; como montar o pacote demora,
    // mostramos um botão para um toque novo.
    $('#pronto')?.remove();
    const div = document.createElement('div');
    div.id = 'pronto';
    div.innerHTML = `<div class="cartao"><b>Pacote pronto</b><p class="ajuda">${esc(nome)} · ${mb} MB</p>
      <div class="linha"><button class="btn" data-a="enviar">Enviar agora</button><button class="btn sec" data-a="baixar">Baixar</button>
      <button class="btn sec" data-a="fechar">Fechar</button></div></div>`;
    document.body.append(div);
    div.querySelector('[data-a=fechar]').onclick = () => div.remove();
    div.querySelector('[data-a=baixar]').onclick = () => { div.remove(); baixar(); };
    div.querySelector('[data-a=enviar]').onclick = async () => {
      try {
        if (!navigator.canShare?.({ files: [file] })) throw new Error('compartilhamento de arquivos indisponível');
        await navigator.share({ files: [file], title: nome });
        div.remove();
        aviso('Pacote enviado.');
      } catch (err) {
        if (err.name === 'AbortError') return;
        console.error(err);
        aviso(`Não foi possível compartilhar (${err.message}). Use “Baixar” e envie o arquivo pela pasta Downloads.`, 8000);
      }
    };
    limpezas.push(() => div.remove());
  } catch (err) {
    console.error(err);
    aviso('Erro ao exportar: ' + err.message, 6000);
  }
}

async function importar(file) {
  aviso('Lendo pacote…', 60000);
  const m = await readZip(file);
  if (!m.has('vistoria.json')) throw new Error('vistoria.json não encontrado no pacote.');
  const js = JSON.parse(await m.get('vistoria.json').text());
  if (!String(js.formato || '').startsWith('zmc-vistoria')) throw new Error('Pacote em formato desconhecido.');
  const jpg = (arq) => { const b = m.get(arq); return b ? new Blob([b], { type: 'image/jpeg' }) : null; };
  const id = js.obra?.id || uid();
  if (await get('obras', id)) {
    if (!confirm('Esta vistoria já existe neste aparelho. Substituir pela versão do pacote?')) { aviso('Importação cancelada.'); return; }
    await apagarObra(id);
  }
  const mapa = {};
  for (const [i, pl] of (js.plantas || []).entries()) {
    const b = jpg(pl.arquivo);
    if (!b) continue;
    const nid = pl.id || uid();
    mapa[pl.id] = nid;
    await put('plantas', { id: nid, obraId: id, nome: pl.nome, blobId: await guardarBlob(b), w: pl.w, h: pl.h, ordem: i });
  }
  for (const [i, p] of (js.pontos || []).entries()) {
    let croqui = null;
    if (p.croqui?.arquivo && jpg(p.croqui.arquivo)) {
      croqui = { plantaId: mapa[p.croqui.plantaId] || null, rect: p.croqui.rect, setas: p.croqui.setas || [], blobId: await guardarBlob(jpg(p.croqui.arquivo)) };
    }
    const fotos = [];
    for (const f of p.fotos || []) { const b = jpg(f.arquivo); if (b) fotos.push({ blobId: await guardarBlob(b), legenda: f.legenda || '' }); }
    await put('pontos', {
      id: p.id || uid(), obraId: id, ordem: i, titulo: p.titulo || '', localizacao: p.localizacao || '', croqui, fotos,
      comentario: p.comentario || '', riscoNivel: p.risco?.nivel || '', riscoTexto: p.risco?.texto || '', acao: p.acao || '', criado: Date.now(),
    });
  }
  const o = js.obra || {};
  const satB = o.satelite ? jpg(o.satelite) : null;
  await put('obras', { id, nome: o.nome || '', documento: o.documento || '', data: o.data || '', endereco: o.endereco || '', geo: o.geo || null,
    sateliteBlobId: satB ? await guardarBlob(satB) : null, sateliteFonte: o.sateliteFonte || '',
    anamnese: o.anamnese || '', observacoes: o.observacoes || '', ultimaPlanta: mapa[o.ultimaPlanta], criado: Date.now() });
  aviso('Pacote importado.');
  location.hash = '#/obra/' + id;
}

// ---------------------------------------------------------------- roteamento
async function rota() {
  await flush();
  if (rec) rec.stop();
  limpezas.forEach((f) => f());
  limpezas = [];
  urls.forEach((u) => URL.revokeObjectURL(u));
  urls = [];
  indicador('');
  const [, v, id] = (location.hash || '#/').split('/');
  try {
    if (v === 'obra') await vObra(id);
    else if (v === 'ponto') await vPonto(id);
    else if (v === 'croqui') await vCroqui(id);
    else await vInicio();
  } catch (e) {
    console.error(e);
    tela.innerHTML = `<div class="vazio">Erro: ${esc(e.message)}<br><br><a class="btn sec" href="#/">Início</a></div>`;
  }
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', rota);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
navigator.storage?.persist?.();
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
rota();
