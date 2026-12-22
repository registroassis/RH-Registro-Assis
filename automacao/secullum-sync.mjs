// Sincroniza atestados do RH (Firestore) -> Secullum Ponto Web (afastamentos).
// - Nunca envia CID, médico, CRM nem anexos.
// - Só envia atestados lançados NO RH a partir de SYNC_DESDE (nunca o histórico).
// - Não reenvia o que já foi enviado (marcação em rhu_integracao/secullum_atestados).
// - Logs públicos: só contagens, nunca nomes, CPFs, datas ou matrículas.
import admin from 'firebase-admin';

const DRY = !/false/i.test(process.env.DRY_RUN || 'true');
const DESDE = process.env.SYNC_DESDE || new Date().toISOString().slice(0, 10);
const JUSTIFICATIVA = process.env.SECULLUM_JUSTIFICATIVA || 'AT. MED';
const AUTH = 'https://autenticador.secullum.com.br';
const API = 'https://pontowebintegracaoexterna.secullum.com.br/IntegracaoExterna';

function falha(msg) { console.error('ERRO: ' + msg); process.exit(1); }
const need = (k) => process.env[k] || falha(`segredo ausente: ${k}`);

const chave = JSON.parse(need('FIREBASE_CHAVE'));
admin.initializeApp({ credential: admin.credential.cert(chave) });
const db = admin.firestore();

const g = (o, ...ns) => { for (const n of ns) { const k = Object.keys(o || {}).find((x) => x.toLowerCase() === n.toLowerCase()); if (k && o[k] != null && String(o[k]).trim() !== '') return o[k]; } return undefined; };
const semZeros = (v) => String(v ?? '').trim().replace(/^0+/, '');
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
const soDigitos = (v) => String(v ?? '').replace(/\D/g, '');

async function lerItens(nome) {
  const s = await db.collection('rhu').doc(nome).get();
  return s.exists ? (s.data().itens || []) : [];
}

async function token() {
  const r = await fetch(`${AUTH}/Token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'password', username: need('SECULLUM_EMAIL'),
      password: need('SECULLUM_SENHA'), client_id: '3',
    }),
  });
  if (!r.ok) falha(`login na Secullum recusado (HTTP ${r.status})`);
  const j = await r.json();
  if (!j.access_token) falha('login na Secullum sem token');
  return j.access_token;
}

async function http(url, tk, banco, opt = {}) {
  const h = { Accept: 'application/json', Authorization: `Bearer ${tk}`, ...(opt.headers || {}) };
  if (banco) h.secullumidbancoselecionado = String(banco);
  return fetch(url, { ...opt, headers: h });
}

const tk = await token();
const rb = await http(`${AUTH}/ContasSecullumExterno/ListarBancos`, tk);
if (!rb.ok) falha(`listar bancos falhou (HTTP ${rb.status})`);
const bancos = await rb.json();
if (!Array.isArray(bancos) || !bancos.length) falha('nenhum banco Secullum disponível');
const banco = process.env.SECULLUM_BANCO_ID || bancos[0].id;
console.log(`bancos disponíveis: ${bancos.length}`);

// Justificativa existe?
const rj = await http(`${API}/Justificativas`, tk, banco);
const justs = rj.ok ? await rj.json() : [];
console.log('justificativas: ' + (Array.isArray(justs) ? justs.length : 0) + '; campos: ' + (justs[0] ? Object.keys(justs[0]).join(', ') : '-') + '; nomes: ' + (Array.isArray(justs) ? justs.map((j) => JSON.stringify(g(j, 'nomeAbreviado', 'nomeCurto', 'descricao', 'nome') ?? '')).join(' ') : ''));
const nomeJust = (j) => String(g(j, 'nomeAbreviado', 'nomeCompleto', 'nome') ?? '').trim();
const existeJust = Array.isArray(justs) && justs.some((j) => nomeJust(j) === JUSTIFICATIVA);
console.log(`justificativa "${JUSTIFICATIVA}" encontrada na Secullum: ${existeJust ? 'sim' : 'NÃO'}`);
if (!existeJust) falha('justificativa não encontrada; ajuste SECULLUM_JUSTIFICATIVA');

// Funcionários da Secullum: numeroFolha -> { cpf, pis }
const rf = await http(`${API}/Funcionarios`, tk, banco);
if (!rf.ok) falha(`listar funcionários falhou (HTTP ${rf.status})`);
const funcs = await rf.json();
if (!Array.isArray(funcs)) falha('resposta de funcionários inesperada');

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
for (const f of funcs) {
  const k = semZeros(g(f, 'numeroFolha', 'matricula'));
  if (k && !g(f, 'demissao')) porFolha.set(k, { cpf: soDigitos(g(f, 'cpf')), pis: soDigitos(g(f, 'numeroPis', 'pis')), nome: nn(g(f, 'nome')) });
}
console.log(`funcionários na Secullum: ${funcs.length}; com número de folha: ${porFolha.size}`);


const porNome = new Map(), porPN = new Map();
for (const f of funcs) {
  if (g(f, 'demissao')) continue;
  const reg = { cpf: soDigitos(g(f, 'cpf')), pis: soDigitos(g(f, 'numeroPis', 'pis')) };
  porNome.set(nn(g(f, 'nome')), reg);
  porPN.set(pn(g(f, 'nome')), [...(porPN.get(pn(g(f, 'nome'))) || []), reg]);
}

const [atestados, colabs] = await Promise.all([lerItens('atestados'), lerItens('colaboradores')]);
const colabPorId = new Map(colabs.map((c) => [c.id, c]));

const marcRef = db.collection('rhu_integracao').doc('secullum_atestados');
const marc = (await marcRef.get()).data() || {};
const enviados = marc.enviados || {};

const candidatos = atestados.filter((a) =>
  a && a.id && a.dataInicial && a.dataFinal &&
  a.lancadoPor !== 'Importação Cartão Ponto' &&
  String(a.lancadoEm || '').slice(0, 10) >= DESDE &&
  !(enviados[a.id] && (enviados[a.id].status === 'ok' || enviados[a.id].status === 'manual')));
console.log(`atestados no RH: ${atestados.length}; novos a enviar (desde ${DESDE}): ${candidatos.length}`);


// Texto do motivo no Secullum: o que a Bea lançou no RH, SEM o CID (nem a descrição do CID).
const pareceCid = (t, a) => /\b[A-TV-Z]\d{2}(\.\d{1,2})?\b/i.test(t) || (a.cid && t.toUpperCase().includes(String(a.cid).toUpperCase())) || (a.cidDescricao && t.toLowerCase().includes(String(a.cidDescricao).toLowerCase()));
function montarMotivo(a) {
  const partes = ['Atestado médico'];
  if (a.medico) partes.push(`Dr(a). ${String(a.medico).trim()}`);
  if (a.crm) partes.push(`CRM ${String(a.crm).trim()}`);
  if (a.tipoAtendimento) partes.push(String(a.tipoAtendimento).trim());
  const obs = String(a.observacao || '').trim();
  if (obs && !pareceCid(obs, a)) partes.push(obs);
  return partes.join(' · ').slice(0, 250);
}

let ok = 0, semFuncionario = 0, erro = 0;
// Atestado de algumas horas = "Ajuste Parcial" no Secullum, que a API deles não oferece: fica para lançar à mão.
const ehParcial = (a) => !!(a.horaInicio && a.horaFim) || Number(a.horas) > 0; // no RH, atestado de horas tem horário de início e fim
let manuais = 0;
for (const a of candidatos) {
  if (ehParcial(a)) { manuais++; enviados[a.id] = { status: 'manual', em: new Date().toISOString() }; continue; }
  const cb = colabPorId.get(a.colaboradorId); const f = cb ? acharFunc(cb, porFolha, porNome, porPN) : null;
  if (!f || (!f.cpf && !f.pis)) { semFuncionario++; continue; }
  const corpo = { dataInclusao: new Date().toISOString().slice(0, 10), inicio: a.dataInicial, fim: a.dataFinal, motivo: montarMotivo(a), justificativaNome: JUSTIFICATIVA };
  if (f.cpf) corpo.cpf = f.cpf; if (f.pis) corpo.numeroPis = f.pis;
  if (DRY) { ok++; continue; }
  const r = await http(`${API}/FuncionariosAfastamentos`, tk, banco, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo),
  });
  const agora = new Date().toISOString();
  if (r.ok) { ok++; enviados[a.id] = { status: 'ok', em: agora }; }
  else { erro++; const corpoErro = (await r.text().catch(() => '')).replace(/\d/g, '9').replace(/[A-Za-zÀ-ú]{4,}\s+[A-Za-zÀ-ú]{2,}\s+[A-Za-zÀ-ú]{3,}/g, '…').slice(0, 300); console.log(`erro HTTP ${r.status} ao enviar atestado: ${corpoErro}`); enviados[a.id] = { status: 'erro', http: r.status, em: agora }; }
}
console.log(`atestados de algumas horas (lançar o Ajuste Parcial à mão no Secullum): ${manuais}`);
if (!DRY && candidatos.length) await marcRef.set({ enviados }, { merge: true });

console.log(`${DRY ? 'TESTE (nada foi enviado). ' : ''}prontos/enviados: ${ok}; sem funcionário correspondente: ${semFuncionario}; com erro: ${erro}`);
if (erro) process.exitCode = 1;
