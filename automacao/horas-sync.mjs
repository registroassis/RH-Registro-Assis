// Atualiza a área "Meu banco de horas": lista de nomes + saldo de cada colaborador (Secullum -> Firestore).
// Logs públicos: só contagens e nomes de colunas, nunca nomes de pessoas, CPFs, matrículas ou valores.
import admin from 'firebase-admin';
import { createHash } from 'node:crypto';

const DRY = !/false/i.test(process.env.DRY_RUN || 'true');
const AUTH = 'https://autenticador.secullum.com.br';
const API = 'https://pontowebintegracaoexterna.secullum.com.br/IntegracaoExterna';
const falha = (m) => { console.error('ERRO: ' + m); process.exit(1); };
const need = (k) => process.env[k] || falha(`segredo ausente: ${k}`);

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(need('FIREBASE_CHAVE'))) });
const db = admin.firestore();
const g = (o, ...ns) => { for (const n of ns) { const k = Object.keys(o || {}).find((x) => x.toLowerCase() === n.toLowerCase()); if (k && o[k] != null && String(o[k]).trim() !== '') return o[k]; } return undefined; };
const semZeros = (v) => String(v ?? '').trim().replace(/^0+/, '');
const dig = (v) => String(v ?? '').replace(/\D/g, '');
const nn = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const pn = (v) => { const t = nn(v).split(' '); return t.length > 1 ? t[0] + ' ' + t[t.length - 1] : t[0]; };
// acha o funcionário na Secullum: 1) matrícula = número de folha; 2) nome completo; 3) primeiro + último nome (se único)
function acharFunc(c, porFolha, porNome, porPN) {
  // 1) nome completo igual; 2) primeiro + último nome, se só houver uma pessoa assim;
  // 3) matrícula = número de folha, SOMENTE se o primeiro nome também for igual. Nunca só pela matrícula.
  const exato = porNome.get(nn(c.nome)); if (exato) return exato;
  const pp = porPN.get(pn(c.nome)) || []; if (pp.length === 1) return pp[0];
  const f = porFolha.get(semZeros(c.matricula));
  if (f && f.nome && nn(c.nome).split(' ')[0] === f.nome.split(' ')[0]) return f;
  return null;
}
const cod = (m) => createHash('sha256').update('horas|' + m).digest('hex').slice(0, 8);

const tr = await fetch(`${AUTH}/Token`, { method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
  body: new URLSearchParams({ grant_type: 'password', username: need('SECULLUM_EMAIL'), password: need('SECULLUM_SENHA'), client_id: '3' }) });
if (!tr.ok) falha(`login na Secullum recusado (HTTP ${tr.status})`);
const tk = (await tr.json()).access_token || falha('login sem token');
const H = (b) => ({ Accept: 'application/json', Authorization: `Bearer ${tk}`, ...(b ? { secullumidbancoselecionado: String(b) } : {}) });
const rb = await fetch(`${AUTH}/ContasSecullumExterno/ListarBancos`, { headers: H() });
if (!rb.ok) falha(`listar bancos falhou (HTTP ${rb.status})`);
const bancos = await rb.json();
const banco = process.env.SECULLUM_BANCO_ID || bancos[0]?.id || falha('sem banco Secullum');

const rf = await fetch(`${API}/Funcionarios`, { headers: H(banco) });
if (!rf.ok) falha(`listar funcionários falhou (HTTP ${rf.status})`);
const funcs = await rf.json();

// diagnóstico (sem dados pessoais): formato dos campos
{
  const k = funcs[0] ? Object.keys(funcs[0]) : [];
  const cont = (n) => funcs.filter((f) => g(f, n) !== undefined).length;
  console.log('campos do funcionário: ' + k.join(', '));
  console.log('preenchidos -> ' + ['numeroFolha','cpf','numeroPis','demissao'].map((n) => `${n}: ${cont(n)}/${funcs.length}`).join(' | '));
  const tam = new Set(funcs.map((f) => String(g(f, 'numeroFolha') ?? '').trim().length));
  console.log('tamanhos do número de folha: ' + [...tam].sort().join(','));
}
const porFolha = new Map();
for (const f of funcs) { const k = semZeros(g(f, 'numeroFolha', 'matricula')); if (k && !g(f, 'demissao')) porFolha.set(k, { cpf: dig(g(f, 'cpf')), pis: dig(g(f, 'numeroPis', 'pis')), nome: nn(g(f, 'nome')) }); }


const porNome = new Map(), porPN = new Map();
for (const f of funcs) {
  if (g(f, 'demissao')) continue;
  const reg = { cpf: dig(g(f, 'cpf')), pis: dig(g(f, 'numeroPis', 'pis')) };
  porNome.set(nn(g(f, 'nome')), reg);
  porPN.set(pn(g(f, 'nome')), [...(porPN.get(pn(g(f, 'nome'))) || []), reg]);
}

const colabs = ((await db.collection('rhu').doc('colaboradores').get()).data()?.itens || [])
  .filter((c) => c.status === 'Ativo' && semZeros(c.matricula));
console.log(`colaboradores ativos com matrícula: ${colabs.length}`);

// período: de 26 do mês anterior até 25 deste mês (máx. 1 mês), limitado a hoje
const hoje = new Date(); const iso = (d) => d.toISOString().slice(0, 10);
let ini = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), 26));
if (hoje.getUTCDate() < 26) ini = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() - 1, 26));
let fim = new Date(Date.UTC(ini.getUTCFullYear(), ini.getUTCMonth() + 1, 25));
const ontem = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), hoje.getUTCDate() - 1)); // sempre até o dia anterior
if (fim > ontem) fim = ontem;
if (fim < ini) fim = ini;

function pares(r) {
  const cols = (r.colunas || r.Colunas || []).map((c) => (typeof c === 'string' ? c : c.nome ?? c.titulo ?? c.descricao ?? c.cabecalho ?? ''));
  const tot = r.totais ?? r.Totais;
  if (Array.isArray(tot) && cols.length && tot.length === cols.length) return cols.map((c, i) => [c, tot[i]]);
  if (Array.isArray(tot)) return tot.map((t, i) => [t.nome ?? t.titulo ?? t.coluna ?? cols[i] ?? '', t.valor ?? t.total ?? t.Valor]);
  if (tot && typeof tot === 'object') return Object.entries(tot);
  return [];
}

const txt = (c) => (c == null ? '' : typeof c === 'object' ? String(c.valor ?? c.texto ?? c.text ?? c.value ?? '') : String(c)).trim();
const celulas = (l, cols) => {
  if (Array.isArray(l)) return l.map(txt);
  const v = l.Value ?? l.value ?? l.valores ?? l.celulas ?? l.Celulas;
  if (Array.isArray(v)) return v.map(txt);
  if (v && typeof v === 'object') {
    const ks = Object.keys(v);
    return cols ? cols.map((c) => txt(v[c] ?? v[ks.find((x) => x.toLowerCase() === String(c).toLowerCase())])) : Object.values(v).map(txt);
  }
  return Object.values(l).map(txt);
};
const dataDe = (l, c, iData) => {
  const t = (c[iData >= 0 ? iData : 0] || '') + ' ' + txt(l.Key ?? l.key);
  let m = t.match(/(\d{2})\/(\d{2})\/(\d{4})/); if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = t.match(/(\d{4})-(\d{2})-(\d{2})/); return m ? m[0] : null;
};
const hora = /^\d{1,3}:\d{2}$/;
// Lê as linhas diárias e aponta dias com falta ou batida esquecida
function ocorrencias(r) {
  const cols = (r.colunas || r.Colunas || []).map((c) => (typeof c === 'string' ? c : c.nome ?? c.titulo ?? c.descricao ?? c.cabecalho ?? ''));
  const linhas = r.linhas || r.Linhas || [];
  const iData = cols.findIndex((c) => /^data/i.test(c));
  const iBat = cols.map((c, i) => (/entrada|sa[ií]da/i.test(c) ? i : -1)).filter((i) => i >= 0);
  const iFalta = cols.findIndex((c) => /^falta/i.test(c));
  const out = [];
  for (const l of linhas) {
    const c = celulas(l, cols);
    const data = dataDe(l, c, iData);
    if (!data) continue;
    const bat = iBat.map((i) => c[i] || '');
    const marcadas = bat.filter((v) => hora.test(v)).length;
    const texto = bat.some((v) => v && !hora.test(v)); // justificativa, folga, feriado...
    const faltou = iFalta >= 0 && /[1-9]/.test(c[iFalta] || '');
    const dbg = `batidas=${JSON.stringify(bat.map((v) => v.replace(/\d/g, '9')))} faltas=${JSON.stringify((c[iFalta] || '').replace(/\d/g, '9'))} dow=${new Date(data + 'T12:00:00Z').getUTCDay()} outrasColunasComTexto=${JSON.stringify(c.map((v, i) => (!iBat.includes(i) && i !== iData && /[A-Za-zÀ-ú]{2,}/.test(v) ? cols[i] + ':' + v : null)).filter(Boolean))}`;
    const fm = (() => { const m = (c[iFalta] || '').match(/(\d+):(\d{2})/); return m ? +m[1] * 60 + +m[2] : 0; })();
    if (texto) continue; // justificativa, folga, feriado, atestado...
    if (marcadas === 0 && faltou) out.push({ data, tipo: 'falta', valor: c[iFalta], dbg });
    else if (marcadas % 2 === 1) out.push({ data, tipo: 'batida', valor: c[iFalta] || '', dbg });
    else if (marcadas > 0 && marcadas <= 2 && fm >= 60) out.push({ data, tipo: 'batida', valor: c[iFalta] || '', dbg }); // só 1 par de batidas e muitas horas faltando
  }
  return out;
}

const lista = db.collection('horas_publico').doc('lista');
const antigos = new Map(((await lista.get()).data()?.itens || []).map((i) => [i.cod, i.v || 1]));
const itens = []; let ok = 0, sem = 0, erro = 0, rotulosMostrados = false, nOc = 0, comSaldo = 0, esperado = 0, limite = false;
for (const c of colabs) { const k = cod(semZeros(c.matricula)); itens.push({ cod: k, nome: c.nome, v: antigos.get(k) || 1 }); }
if (!DRY) await lista.set({ itens, atualizadoEm: new Date().toISOString() }); // nomes primeiro: não dependem das consultas

// ---- Orçamento de consultas por hora (limite da Secullum: 100/hora) ----
// 70 para a atualização automática (em lotes, de 10 em 10 min) e 30 reservadas para quando um colaborador pede "Atualizar agora".
const LIM_AUTO = Number(process.env.HORAS_LIM_AUTO || 70), LIM_MAN = Number(process.env.HORAS_LIM_MANUAL || 30), LOTE = Number(process.env.HORAS_LOTE || 11);
const horaChave = new Date().toISOString().slice(0, 13);
const ctlRef = db.collection('horas_controle').doc('consumo');
let ctl = (await ctlRef.get()).data() || {};
if (ctl.hora !== horaChave) ctl = { hora: horaChave, auto: 0, manual: 0 };
const atual = new Map((await db.collection('horas_saldos').get()).docs.map((d) => [d.id, d.data().vm === 2 ? d.data().atualizadoEm || '' : '']));
const pedidos = new Map((await db.collection('horas_pedidos').get()).docs.map((d) => [d.id, d.data().ts?.toDate?.().toISOString() || '']));
const porCod = new Map(colabs.map((c) => [cod(semZeros(c.matricula)), c]));
const manuais = [...pedidos.entries()].filter(([k, em]) => porCod.has(k) && em > (atual.get(k) || '')).sort((x, y) => (x[1] < y[1] ? -1 : 1))
  .slice(0, Math.max(0, LIM_MAN - ctl.manual)).map(([k]) => k);
const nAuto = Math.max(0, Math.min(LOTE, LIM_AUTO - ctl.auto));
const autos = [...porCod.keys()].filter((k) => !manuais.includes(k)).sort((x, y) => ((atual.get(x) || '') < (atual.get(y) || '') ? -1 : 1)).slice(0, nAuto);
console.log(`consultas nesta hora até agora: automáticas ${ctl.auto}/${LIM_AUTO}, por pedido ${ctl.manual}/${LIM_MAN}; neste ciclo: ${autos.length} automáticas + ${manuais.length} por pedido`);
let fila = [...manuais.map((k) => [k, 'manual']), ...autos.map((k) => [k, 'auto'])];
const SO = nn(process.env.HORAS_SO || ''); // diagnóstico de uma pessoa só (não grava)
if (SO) fila = [...porCod.entries()].filter(([, c]) => nn(c.nome).includes(SO)).slice(0, 1).map(([k]) => [k, 'manual']);

for (const [k, tipo] of fila) {
  const c = porCod.get(k);
  const m = semZeros(c.matricula);
  const f = acharFunc(c, porFolha, porNome, porPN);
  if (!f || (!f.cpf && !f.pis)) { sem++; if (!DRY) await db.collection('horas_saldos').doc(k).set({ itens: [], ocorrencias: [], atualizadoEm: new Date().toISOString(), semCadastro: true, vm: 2 }); continue; }
  const corpo = { dataInicial: iso(ini), dataFinal: iso(fim) };
  if (f.cpf) corpo.funcionarioCpf = f.cpf; else corpo.funcionarioPis = f.pis;
  ctl[tipo]++;
  let r, tentativas = 0;
  for (;;) {
    r = await fetch(`${API}/Calcular`, { method: 'POST', headers: { ...H(banco), 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
    if (r.status !== 429 || ++tentativas > 3 || esperado > 240) break;
    const seg = Math.min(Math.max(Number(r.headers.get('retry-after')) || 90, 30), 300); // limite da Secullum: 100 consultas/hora
    if (tentativas === 1) console.log('limite de consultas da Secullum atingido; aguardando para continuar');
    esperado += seg; await new Promise((res) => setTimeout(res, seg * 1000));
  }
  if (r.status === 429) { limite = true; break; }
  if (!r.ok) { erro++; console.log(`erro HTTP ${r.status} ao calcular um colaborador`); continue; }
  const rj = await r.json();
  const ps = pares(rj); const oc = ocorrencias(rj); nOc += oc.length; for (const o of oc) { if ((globalThis.__am = (globalThis.__am || 0) + 1) <= 12) console.log(`amostra ${o.tipo}: ${o.dbg}`); }
  if (!rotulosMostrados) { console.log('colunas retornadas pela Secullum: ' + ps.map(([a]) => a).join(' | ')); rotulosMostrados = true; }
  const val = (re) => { const x = ps.find(([a]) => re.test(String(a))); return x ? String(x[1] ?? '').trim() : ''; };
  const cols = (rj.colunas || rj.Colunas || []).map((x) => (typeof x === 'string' ? x : x.nome ?? x.titulo ?? x.descricao ?? x.cabecalho ?? ''));
  const iBT = cols.findIndex((x) => /^bsaldo$/i.test(x)); // saldo acumulado dia a dia: vale o da última linha (ontem)
  let saldo = '';
  for (const l of (rj.linhas || rj.Linhas || [])) { const v = celulas(l, cols)[iBT]; if (iBT >= 0 && /^[+-]?\d{1,3}:\d{2}$/.test(v || '')) saldo = v; }
  if (!globalThis.__dbg) { globalThis.__dbg = 1;
    const L = rj.linhas || rj.Linhas || [];
    const mask = (v) => String(v ?? '').replace(/\d/g, '9');
    console.log(`diag: colunas=${cols.length}; linhas=${L.length}; indice BSaldo=${iBT}; linha0 é ${Array.isArray(L[0]) ? 'lista' : typeof L[0]}; células linha0=${L[0] ? celulas(L[0], cols).length : 0}; chaves linha0=${L[0] && !Array.isArray(L[0]) ? Object.keys(L[0]).slice(0, 12).join(',') : '-'}; Value é ${Array.isArray(L[0]?.Value) ? 'lista' : typeof L[0]?.Value}; chaves de Value=${L[0]?.Value && typeof L[0].Value === 'object' && !Array.isArray(L[0].Value) ? Object.keys(L[0].Value).slice(0, 6).join(',') : '-'}; Key mascarada=${JSON.stringify(mask(L[0]?.Key))}`);
    console.log('diag: BSaldo (últimas 3, dígitos mascarados): ' + L.slice(-3).map((l) => JSON.stringify(mask(celulas(l, cols)[iBT]))).join(' '));
  }
  const sel = [];
  if (saldo) sel.push({ rotulo: 'Saldo do banco de horas (até ontem)', valor: saldo.replace(/^\+/, '') });
  if (SO) {
    const L = rj.linhas || rj.Linhas || [], ix = (n) => cols.findIndex((x) => x === n);
    const cel = (l, n) => celulas(l, cols)[ix(n)] || '';
    const mins = (v) => { const m = String(v).match(/^([+-]?)(\d+):(\d{2})$/); return m ? (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]) : null; };
    const ult = L[L.length - 1], pen = L[L.length - 2];
    const tot = (n) => { const x = ps.find(([a]) => a === n); return x ? String(x[1] ?? '').trim() : ''; };
    console.log('diag-bool: saldo última linha == saldo da anterior + BTotal da última: ' + (mins(cel(ult, 'BSaldo')) === (mins(cel(pen, 'BSaldo')) ?? 0) + (mins(cel(ult, 'BTotal')) ?? 0)));
    console.log('diag-bool: BSaldo do total == BSaldo da última linha: ' + (tot('BSaldo') === cel(ult, 'BSaldo').replace(/^\+/, '')));
    console.log('diag-bool: BSaldo da última linha == BSaldo da primeira - BTotal da primeira + soma dos BTotal: ' + (mins(cel(ult, 'BSaldo')) === (mins(cel(L[0], 'BSaldo')) ?? 0) - (mins(cel(L[0], 'BTotal')) ?? 0) + L.reduce((t, l) => t + (mins(cel(l, 'BTotal')) ?? 0), 0)));
    console.log(`diag: linhas com BSaldo vazio=${L.filter((l) => !cel(l, 'BSaldo')).length}/${L.length}; sinal da última=${/^-/.test(cel(ult, 'BSaldo')) ? 'negativo' : 'positivo/zero'}; saldo gravado=${saldo ? 'sim' : 'não'}; sinal do gravado=${/^-/.test(saldo) ? 'negativo' : 'positivo/zero'}; gravado == última linha: ${saldo.replace(/^\+/, '') === cel(ult, 'BSaldo').replace(/^\+/, '')}; total BSaldo tem sinal ${/^-/.test(tot('BSaldo')) ? 'negativo' : 'positivo/zero'}`);
  }
  if (SO) {
    const L = rj.linhas || rj.Linhas || [];
    for (const l of L) {
      const cc = celulas(l, cols), d = dataDe(l, cc, cols.findIndex((x) => /^data/i.test(x)));
      if (!oc.some((o) => o.data === d)) continue;
      console.log(`dia sinalizado (dd=${(d || '').slice(8)}): ` + cols.map((n, i) => (cc[i] ? `${n}=${cc[i]}` : null)).filter(Boolean).join(' | '));
    }
  }
  ok++; if (saldo) comSaldo++;
  if (!DRY) await db.collection('horas_saldos').doc(k).set({ itens: sel, ocorrencias: oc.map(({ dbg, ...o }) => o), de: iso(ini), ate: iso(fim), atualizadoEm: new Date().toISOString(), vm: 2 });
}
if (!DRY && !SO) await ctlRef.set(ctl);
console.log(`${DRY ? 'TESTE (nada foi gravado). ' : ''}saldos lidos: ${ok} (com saldo do banco de horas: ${comSaldo}); dias com falta/batida esquecida: ${nOc}; sem funcionário na Secullum: ${sem}; com erro: ${erro}`);
if (limite) console.log('Parou no limite de consultas da Secullum; os saldos já gravados foram mantidos e o próximo ciclo continua.');
if (erro) process.exitCode = 1; // limite de consultas não conta como erro
