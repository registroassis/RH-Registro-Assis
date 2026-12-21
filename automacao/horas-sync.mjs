// Atualiza a área "Meu banco de horas": lista de nomes + saldo de cada colaborador (Secullum -> Firestore).
// Logs públicos: só contagens e nomes de colunas, nunca nomes de pessoas, CPFs, matrículas ou valores.
import admin from 'firebase-admin';
import { createHash } from 'node:crypto';

const DRY = (process.env.DRY_RUN || 'true') !== 'false';
const COLUNA = new RegExp(process.env.HORAS_COLUNA || 'banco|saldo', 'i');
const AUTH = 'https://autenticador.secullum.com.br';
const API = 'https://pontowebintegracaoexterna.secullum.com.br/IntegracaoExterna';
const falha = (m) => { console.error('ERRO: ' + m); process.exit(1); };
const need = (k) => process.env[k] || falha(`segredo ausente: ${k}`);

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(need('FIREBASE_CHAVE'))) });
const db = admin.firestore();
const semZeros = (v) => String(v ?? '').trim().replace(/^0+/, '');
const dig = (v) => String(v ?? '').replace(/\D/g, '');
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
const porFolha = new Map();
for (const f of funcs) { const k = semZeros(f.numeroFolha ?? f.numeroFolhaPagamento ?? f.matricula); if (k) porFolha.set(k, { cpf: dig(f.cpf), pis: dig(f.numeroPis ?? f.pis) }); }

const colabs = ((await db.collection('rhu').doc('colaboradores').get()).data()?.itens || [])
  .filter((c) => c.status === 'Ativo' && semZeros(c.matricula));
console.log(`colaboradores ativos com matrícula: ${colabs.length}`);

// período: de 26 do mês anterior até 25 deste mês (máx. 1 mês), limitado a hoje
const hoje = new Date(); const iso = (d) => d.toISOString().slice(0, 10);
let ini = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), 26));
if (hoje.getUTCDate() < 26) ini = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() - 1, 26));
let fim = new Date(Date.UTC(ini.getUTCFullYear(), ini.getUTCMonth() + 1, 25));
if (fim > hoje) fim = hoje;

function pares(r) {
  const cols = (r.colunas || r.Colunas || []).map((c) => (typeof c === 'string' ? c : c.nome ?? c.titulo ?? c.descricao ?? c.cabecalho ?? ''));
  const tot = r.totais ?? r.Totais;
  if (Array.isArray(tot) && cols.length && tot.length === cols.length) return cols.map((c, i) => [c, tot[i]]);
  if (Array.isArray(tot)) return tot.map((t, i) => [t.nome ?? t.titulo ?? t.coluna ?? cols[i] ?? '', t.valor ?? t.total ?? t.Valor]);
  if (tot && typeof tot === 'object') return Object.entries(tot);
  return [];
}

const lista = db.collection('horas_publico').doc('lista');
const antigos = new Map(((await lista.get()).data()?.itens || []).map((i) => [i.cod, i.v || 1]));
const itens = []; let ok = 0, sem = 0, erro = 0, rotulosMostrados = false;
for (const c of colabs) {
  const m = semZeros(c.matricula); const k = cod(m);
  itens.push({ cod: k, nome: c.nome, v: antigos.get(k) || 1 });
  const f = porFolha.get(m);
  if (!f || (!f.cpf && !f.pis)) { sem++; continue; }
  const corpo = { dataInicial: iso(ini), dataFinal: iso(fim) };
  if (f.cpf) corpo.funcionarioCpf = f.cpf; else corpo.funcionarioPis = f.pis;
  const r = await fetch(`${API}/Calcular/SomenteTotais`, { method: 'POST', headers: { ...H(banco), 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
  if (!r.ok) { erro++; continue; }
  const ps = pares(await r.json());
  if (!rotulosMostrados) { console.log('colunas retornadas pela Secullum: ' + ps.map(([a]) => a).join(' | ')); rotulosMostrados = true; }
  const sel = ps.filter(([a]) => COLUNA.test(String(a))).map(([a, v]) => ({ rotulo: String(a), valor: String(v ?? '') }));
  ok++;
  if (!DRY) await db.collection('horas_saldos').doc(k).set({ itens: sel, de: iso(ini), ate: iso(fim), atualizadoEm: new Date().toISOString() });
}
if (!DRY) await lista.set({ itens, atualizadoEm: new Date().toISOString() });
console.log(`${DRY ? 'TESTE (nada foi gravado). ' : ''}saldos lidos: ${ok}; sem funcionário na Secullum: ${sem}; com erro: ${erro}`);
if (erro) process.exitCode = 1;
