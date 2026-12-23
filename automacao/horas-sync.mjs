// Atualiza a área "Meu banco de horas" SOB PEDIDO: quando o colaborador abre a página ou toca em "Atualizar agora",
// este robô (que fica de plantão no horário comercial) consulta a Secullum só para aquela pessoa e grava o saldo.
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
// "hoje" pelo relógio de Brasília (não UTC), para o corte do dia anterior não virar antes da meia-noite daqui
const hoje = (() => { const [y, m, d] = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); })();
const iso = (d) => d.toISOString().slice(0, 10);
let ini = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), 26));
if (hoje.getUTCDate() < 26) ini = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() - 1, 26));
let fim = new Date(Date.UTC(ini.getUTCFullYear(), ini.getUTCMonth() + 1, 25));
const ontem = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), hoje.getUTCDate() - 1)); // sempre até o dia anterior
if (fim > hoje) fim = hoje; // igual à tela Cálculos do Secullum: vai até hoje (dia em andamento incluso)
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
    if (marcadas % 2 === 1) out.push({ data, tipo: 'batida', valor: c[iFalta] || '', dbg });
  }
  return out;
}


const lista = db.collection('horas_publico').doc('lista');
const antigos = new Map(((await lista.get()).data()?.itens || []).map((i) => [i.cod, i.v || 1]));
const porCod = new Map(colabs.map((c) => [cod(semZeros(c.matricula)), c]));
const itens = [...porCod.entries()].map(([k, c]) => ({ cod: k, nome: c.nome, v: antigos.get(k) || 1 }));
if (!DRY) await lista.set({ itens, atualizadoEm: new Date().toISOString() }); // lista de nomes da tela de acesso

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const LIM_HORA = Number(process.env.HORAS_LIM_HORA || 95); // limite da Secullum: 100 consultas/hora
const MINUTOS = Number(process.env.HORAS_MINUTOS || 55);
const ATE_HORA_UTC = Number(process.env.HORAS_ATE_UTC || 20); // 20h UTC = 17h de Brasília
const horaUtc = () => new Date().getUTCHours();
const fimPlantao = Math.min(Date.now() + MINUTOS * 60000, new Date().setUTCHours(ATE_HORA_UTC, 0, 0, 0));
const ctlRef = db.collection('horas_controle').doc('consumo');
let ctl = (await ctlRef.get()).data() || {};
let ok = 0, sem = 0, erro = 0, comSaldo = 0, nOc = 0;

// consulta e grava UM colaborador. Devolve 'ok' | 'sem' | 'erro' | 'limite'
async function atualizar(k) {
  const c = porCod.get(k);
  const f = acharFunc(c, porFolha, porNome, porPN);
  if (!f || (!f.cpf && !f.pis)) {
    if (!DRY) await db.collection('horas_saldos').doc(k).set({ itens: [], ocorrencias: [], atualizadoEm: new Date().toISOString(), semCadastro: true, vm: 2 });
    return 'sem';
  }
  const chave = new Date().toISOString().slice(0, 13);
  if (ctl.hora !== chave) ctl = { hora: chave, n: 0 };
  if (ctl.n >= LIM_HORA) return 'limite';
  const corpo = { dataInicial: iso(ini), dataFinal: iso(fim) };
  if (f.cpf) corpo.funcionarioCpf = f.cpf; else corpo.funcionarioPis = f.pis;
  ctl.n++;
  const r = await fetch(`${API}/Calcular`, { method: 'POST', headers: { ...H(banco), 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
  if (r.status === 429) { console.log('limite de consultas da Secullum atingido'); ctl.n = LIM_HORA; return 'limite'; }
  if (!r.ok) { console.log(`erro HTTP ${r.status} ao calcular um colaborador`); return 'erro'; }
  const rj = await r.json();
  const oc = ocorrencias(rj); nOc += oc.length;
  const cols = (rj.colunas || rj.Colunas || []).map((x) => (typeof x === 'string' ? x : x.nome ?? x.titulo ?? x.descricao ?? x.cabecalho ?? ''));
  const iBT = cols.findIndex((x) => /^bsaldo$/i.test(x)); // saldo acumulado dia a dia: vale o da última linha (ontem)
  let saldo = '';
  for (const l of (rj.linhas || rj.Linhas || [])) { const v = celulas(l, cols)[iBT]; if (iBT >= 0 && /^[+-]?\d{1,3}:\d{2}$/.test(v || '')) saldo = v; }
  const sel = saldo ? [{ rotulo: 'Saldo do banco de horas', valor: saldo.replace(/^\+/, '') }] : [];
  if (saldo) comSaldo++;
  if (!DRY) {
    await db.collection('horas_saldos').doc(k).set({ itens: sel, ocorrencias: oc.map(({ dbg, ...o }) => o), de: iso(ini), ate: iso(fim), atualizadoEm: new Date().toISOString(), vm: 2 });
    await ctlRef.set(ctl);
  }
  return 'ok';
}

// ---- diagnóstico agregado (só contagens): que justificativas aparecem nos dias do cartão ponto ----
if (process.env.HORAS_DIAG === '1') {
  const cont = {}, colsJust = new Set(); let dias = 0, comAjuste = 0, afast = 0;
  for (const [k, c] of porCod) {
    const f = acharFunc(c, porFolha, porNome, porPN); if (!f) continue;
    const corpo = { dataInicial: iso(ini), dataFinal: iso(fim) }; if (f.cpf) corpo.funcionarioCpf = f.cpf; else corpo.funcionarioPis = f.pis;
    const r = await fetch(`${API}/Calcular`, { method: 'POST', headers: { ...H(banco), 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
    if (!r.ok) continue; const rj = await r.json();
    const cols = (rj.colunas || rj.Colunas || []).map((x) => (typeof x === 'string' ? x : x.nome ?? x.titulo ?? x.descricao ?? x.cabecalho ?? ''));
    cols.forEach((n) => { if (/just|abono|ajus|afast|obs/i.test(n)) colsJust.add(n); });
    const iJ = cols.findIndex((x) => /justpa/i.test(x)), iA = cols.findIndex((x) => x === 'Ajuste');
    for (const l of (rj.linhas || rj.Linhas || [])) { dias++; const cc = celulas(l, cols);
      if (iJ >= 0 && cc[iJ]) cont[cc[iJ].replace(/\d/g, '9')] = (cont[cc[iJ].replace(/\d/g, '9')] || 0) + 1;
      if (iA >= 0 && cc[iA]) comAjuste++; }
  }
  console.log('diag-just: colunas relacionadas: ' + [...colsJust].join(' | '));
  console.log('diag-just: dias lidos=' + dias + '; dias com valor em Ajuste=' + comAjuste + '; JustPa (mascarado, contagem)=' + JSON.stringify(cont));
  process.exit(0);
}
// ---- conferência de uma pessoa: compara o saldo calculado com o valor certo SEM mostrar o valor (só o hash) ----
if (process.env.HORAS_CONF) {
  const [parte, hashEsperado] = process.env.HORAS_CONF.split('|');
  const alvo = [...porCod.entries()].find(([, c]) => nn(c.nome).includes(nn(parte)));
  if (!alvo) { console.log('conferência: pessoa não encontrada'); process.exit(0); }
  ctl = {}; const res = await atualizar(alvo[0]);
  const d = DRY ? null : (await db.collection('horas_saldos').doc(alvo[0]).get()).data();
  const saldoGravado = (d?.itens?.[0]?.valor || '');
  console.log(`conferência: resultado=${res}; saldo gravado == valor certo: ${createHash('sha256').update(saldoGravado).digest('hex') === hashEsperado}; período termina em ontem: ${d?.ate === iso(new Date(hoje.getTime() - 86400000))}; tem saldo: ${!!saldoGravado}`);
  process.exit(0);
}
// ---- teste geral: atualiza todos uma vez e mostra só contagens (sem nomes nem valores) ----
if (process.env.HORAS_TESTE === '1') {
  const cont = { ok: 0, sem: 0, erro: 0, limite: 0 };
  for (const k of porCod.keys()) { const r = await atualizar(k); cont[r]++; await dormir(300); }
  // quem ficou sem ligação: só o código (hash) e o formato do nome, sem revelar nomes
  const ligados = new Set(); const sem = [];
  for (const [k, c] of porCod) { const f = acharFunc(c, porFolha, porNome, porPN); if (f) ligados.add(f.nome); else sem.push(k); }
  const forma = (n) => String(n).split(/\s+/).map((w) => w[0] + '.'.repeat(Math.max(0, w.length - 1))).join(' ');
  const livres = [...porNome.values()].filter((r) => !ligados.has(r.nome)).map((r) => forma(r.nome));
  console.log(`sem ligação no RH (cod): ${sem.join(',')}; funcionários ativos do Secullum sem ligação (formato): ${livres.join(' | ')}`);
  console.log(`teste geral: colaboradores=${porCod.size}; ok=${cont.ok}; sem cadastro no Secullum=${cont.sem}; erro=${cont.erro}; limite=${cont.limite}; com saldo=${comSaldo}; colaboradores com batida/falta apontada=${nOc > 0 ? 'sim' : 'não'} (total de dias apontados=${nOc}); consultas usadas nesta hora=${ctl.n}`);
  process.exit(0);
}
// ---- plantão: atende pedidos assim que chegam (checa a cada 15 s) ----
const Timestamp = admin.firestore.Timestamp;
const saldos = new Map((await db.collection('horas_saldos').get()).docs.map((d) => [d.id, d.data().vm === 2 ? d.data().atualizadoEm || '' : '']));
const pendentes = new Map(); // cod -> ts do pedido (ISO)
let visto = new Date(0);
const ler = async () => {
  const q = await db.collection('horas_pedidos').where('ts', '>', Timestamp.fromDate(visto)).orderBy('ts').get();
  for (const d of q.docs) { const ts = d.data().ts.toDate(); if (ts > visto) visto = ts; if (porCod.has(d.id) && ts.toISOString() > (saldos.get(d.id) || '')) pendentes.set(d.id, ts.toISOString()); }
};
// Encadeamento: 5 min antes de acabar, este plantão agenda o próximo, para nunca haver intervalo sem plantão
let proximoAgendado = false;
async function agendarProximo() {
  proximoAgendado = true;
  if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY || DRY) return;
  const dow = new Date(Date.now() - 3 * 3600000).getUTCDay(); // dia da semana em Brasília
  if (dow === 0 || horaUtc() >= ATE_HORA_UTC - 1) return; // domingo ou perto do fim do expediente
  const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/horas-sync.yml/dispatches`, { method: 'POST',
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28' }, body: JSON.stringify({ ref: 'main', inputs: { minutos: '55' } }) });
  console.log(`próximo plantão agendado: HTTP ${r.status}`);
}
console.log(`plantão iniciado (até ${Math.round((fimPlantao - Date.now()) / 60000)} min)`);
let ciclos = 0;
let ultimaGeral = 0;
const avisados = new Set();
while (Date.now() < fimPlantao && horaUtc() < ATE_HORA_UTC) {
  if (!proximoAgendado && fimPlantao - Date.now() < 5 * 60000) await agendarProximo().catch((e) => console.log('não foi possível agendar o próximo plantão'));
  await ler(); ciclos++;
  // atualização automática de todos a cada 25 min (cerca de 65 consultas/h; sobra folga do limite de 100 para os pedidos "Atualizar agora")
  if (Date.now() - ultimaGeral >= 25 * 60000) { ultimaGeral = Date.now(); for (const [k] of porCod) if (!pendentes.has(k)) pendentes.set(k, '9999-auto'); }
  for (const [k] of [...pendentes.entries()].sort((a, b) => (a[1] < b[1] ? -1 : 1))) {
    const res = await atualizar(k);
    if (res === 'limite') { // avisa quem está esperando e tenta de novo quando a hora virar
      if (!DRY) for (const [kk, tt] of pendentes) { if (tt === '9999-auto') continue; const m = `${kk}|${new Date().toISOString().slice(0, 13)}`; if (!avisados.has(m)) { avisados.add(m); await db.collection('horas_saldos').doc(kk).set({ limiteEm: new Date().toISOString() }, { merge: true }); } }
      break;
    }
    pendentes.delete(k); saldos.set(k, new Date().toISOString());
    if (res === 'ok') ok++; else if (res === 'sem') sem++; else erro++;
  }
  if (DRY) break;
  await dormir(15000);
}
console.log(`${DRY ? 'TESTE (nada foi gravado). ' : ''}plantão encerrado; verificações: ${ciclos}; atualizados: ${ok} (com saldo: ${comSaldo}); sem funcionário na Secullum: ${sem}; dias com batida errada: ${nOc}; com erro: ${erro}; pendentes: ${pendentes.size}`);
if (erro) process.exitCode = 1;
