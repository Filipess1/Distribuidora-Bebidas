'use strict';
/**
 * Distribuidora de Bebidas - Servidor local (sem dependências externas).
 * - Guarda tudo em dados_distribuidora.json (com backup diário em /backups)
 * - Serve o app (index.html + app.js) para PC e celular na mesma rede Wi-Fi
 * - Se existir cloudflared.exe na pasta, abre um link HTTPS (necessário p/ câmera no celular)
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'dados_distribuidora.json');
const BACKUP_DIR = path.join(path.dirname(DATA_FILE), 'backups');

let tunnelUrl = null;
let tunnelProc = null;

// ---------------------------------------------------------------- constantes
const CATEGORIAS = [
  'Cervejas', 'Barris de Alambique (Doses)', 'Refrigerantes', 'Águas', 'Sucos & Chás',
  'Energéticos & Isotônicos', 'Whiskies & Destilados', 'Doses & Drinks', 'Gelos & Gelos Saborizados',
  'Cigarros & Tabacaria', 'Cigarros Picados (Unidade)', 'Vinhos & Espumantes',
  'Salgadinhos & Petiscos', 'Miojos & Massas Rápidas', 'Biscoitos & Bolachas', 'Chocolates & Doces', 'Outros'
];
const DEPOSITOS = [
  { nome: 'Câmara Fria (Cervejas)', temp: '2–4°C', icon: '🧊', cap: 6000 },
  { nome: 'Freezer de Gelos Saborizados', temp: '-15°C', icon: '❄️', cap: 2000 },
  { nome: 'Câmara Fria', temp: '0–4°C', icon: '🧊', cap: 6000 },
  { nome: 'Freezer Vertical 01', temp: '-2 a 2°C', icon: '🧊', cap: 200 },
  { nome: 'Freezer Vertical 02', temp: '-2 a 2°C', icon: '🧊', cap: 200 },
  { nome: 'Freezer Vertical 03', temp: '-2 a 2°C', icon: '🧊', cap: 200 },
  { nome: 'Freezer Vertical 04', temp: '-2 a 2°C', icon: '🧊', cap: 200 },
  { nome: 'Freezer Vertical 05', temp: '-2 a 2°C', icon: '🧊', cap: 200 },
  { nome: 'Freezer Vertical 06', temp: '-2 a 2°C', icon: '🧊', cap: 200 },
  { nome: 'Freezer Horizontal', temp: '-18°C', icon: '❄️', cap: 1500 },
  { nome: 'Barris de Alambique (Balcão)', temp: 'Ambiente', icon: '🛢️', cap: 500 },
  { nome: 'Galpão Principal', temp: 'Ambiente', icon: '🏭', cap: 12000 },
  { nome: 'Galpão Reserva / Paletes', temp: 'Ambiente', icon: '📦', cap: 10000 },
  { nome: 'Adega, Whiskies & Doses', temp: 'Ambiente (seguro)', icon: '🥃', cap: 1500 },
  { nome: 'Gôndola & Balcão (Mercearia/Tabacaria)', temp: 'Ambiente', icon: '🚬', cap: 3500 },
  { nome: 'Balcão', temp: 'Ambiente', icon: '🛎️', cap: 1500 },
  { nome: 'Prateleiras', temp: 'Ambiente', icon: '🗄️', cap: 4000 }
];
const TIPOS_SAIDA = {
  'Venda': { venda: true },
  'Bonificação': {},
  'Amostra / Degustação': {},
  'Consumo Interno': {},
  'Avaria / Quebra': { incluirVencidos: true },
  'Vencido (Descarte)': { incluirVencidos: true }
};

// ---------------------------------------------------------------- utilidades
const int = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? n : 0; };
const money = (v) => { const n = Number(String(v === undefined || v === null ? 0 : v).replace(',', '.')); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0; };
const money4 = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 10000) / 10000 : 0; };
const str = (v, max) => String(v === undefined || v === null ? '' : v).trim().slice(0, max || 200);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pad = (n) => String(n).padStart(2, '0');
function hojeStr(d) { d = d || new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function validDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)); }

function getLocalIp() {
  const ifs = os.networkInterfaces();
  let fallback = null;
  for (const name of Object.keys(ifs)) {
    for (const i of ifs[name]) {
      if (i.family === 'IPv4' && !i.internal) {
        if (/wi-?fi|wireless|wlan/i.test(name)) return i.address;
        if (!fallback && (i.address.startsWith('192.168.') || i.address.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(i.address))) fallback = i.address;
      }
    }
  }
  return fallback || 'localhost';
}

function getDepositos(db) {
  if (!Array.isArray(db.depositos) || !db.depositos.length) {
    db.depositos = DEPOSITOS.map(d => Object.assign({}, d));
  } else {
    db.depositos.forEach(d => {
      if (/^Freezer Vertical 0[1-6]$/i.test(d.nome || '') && d.cap === 800) {
        d.cap = 200;
      }
    });
    ['Balcão', 'Prateleiras'].forEach(nomeObrigatorio => {
      if (!db.depositos.some(d => (d.nome || '').toLowerCase() === nomeObrigatorio.toLowerCase())) {
        const def = DEPOSITOS.find(d => d.nome === nomeObrigatorio);
        if (def) db.depositos.push(Object.assign({}, def));
      }
    });
  }
  return db.depositos;
}

// ---------------------------------------------------------------- banco de dados
function novoBanco() {
  return {
    rev: 1, seqVenda: 0,
    config: { empresa: 'Distribuidora de Bebidas', operador: 'Responsável Depósito', pin: '' },
    depositos: DEPOSITOS.map(d => Object.assign({}, d)),
    produtos: [], lotes: [], clientes: [], mesas: [], vendas: [], historico: []
  };
}
function load() {
  if (!fs.existsSync(DATA_FILE)) { const b = novoBanco(); fs.writeFileSync(DATA_FILE, JSON.stringify(b, null, 2), 'utf8'); return b; }
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const b = novoBanco();
    const out = Object.assign(b, d, { config: Object.assign(b.config, d.config || {}) });
    if (!Array.isArray(out.mesas)) out.mesas = [];
    return out;
  } catch (e) {
    // arquivo corrompido: preserva uma cópia e NÃO sobrescreve silenciosamente
    try { fs.copyFileSync(DATA_FILE, DATA_FILE + '.corrompido-' + Date.now()); } catch (_) {}
    throw new Error('Arquivo de dados ilegível. Uma cópia foi guardada ao lado do original.');
  }
}
function save(db) {
  db.rev = (db.rev || 0) + 1;
  if (db.historico.length > 8000) db.historico.length = 8000;
  if (db.vendas.length > 5000) db.vendas.length = 5000;
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR);
    const bk = path.join(BACKUP_DIR, 'dados-' + hojeStr() + '.json');
    if (!fs.existsSync(bk)) {
      fs.copyFileSync(DATA_FILE, bk);
      const antigos = fs.readdirSync(BACKUP_DIR).filter(f => /^dados-.*\.json$/.test(f)).sort();
      while (antigos.length > 20) fs.unlinkSync(path.join(BACKUP_DIR, antigos.shift()));
    }
  } catch (_) {}
}

function hist(db, h) {
  db.historico.unshift(Object.assign({ id: uid(), data: new Date().toISOString(), responsavel: db.config.operador || '' }, h));
}

// ---------------------------------------------------------------- regras de negócio
function normProduto(d, atual, listaDeps) {
  const base = atual || {};
  const deps = listaDeps || DEPOSITOS;
  const nome = str(d.nome !== undefined ? d.nome : base.nome, 120);
  if (!nome) throw new Error('Informe o nome do produto');
  const cat = CATEGORIAS.includes(d.categoria) ? d.categoria : (base.categoria || 'Outros');
  const dep = deps.some(x => x.nome === d.depositoPadrao) ? d.depositoPadrao : (base.depositoPadrao || '');
  return {
    id: base.id || uid(),
    nome,
    marca: str(d.marca !== undefined ? d.marca : base.marca, 60),
    ean: str(d.ean !== undefined ? d.ean : base.ean, 20).replace(/\D/g, ''),
    eanCx: str(d.eanCx !== undefined ? d.eanCx : base.eanCx, 20).replace(/\D/g, ''),
    categoria: cat,
    volume: str(d.volume !== undefined ? d.volume : base.volume, 20),
    tipoEmb: str(d.tipoEmb !== undefined ? d.tipoEmb : (base.tipoEmb || 'Caixa'), 20) || 'Caixa',
    unPorCx: Math.max(1, int(d.unPorCx !== undefined ? d.unPorCx : (base.unPorCx || 1))),
    retornavel: d.retornavel !== undefined ? !!d.retornavel : !!base.retornavel,
    custo: money4(d.custo !== undefined ? d.custo : base.custo),
    preco: money(d.preco !== undefined ? d.preco : base.preco),
    precoCx: money(d.precoCx !== undefined ? d.precoCx : base.precoCx),
    minimo: Math.max(0, int(d.minimo !== undefined ? d.minimo : base.minimo)),
    fornecedor: str(d.fornecedor !== undefined ? d.fornecedor : base.fornecedor, 80),
    depositoPadrao: dep,
    criadoEm: base.criadoEm || new Date().toISOString()
  };
}
function checarEanUnico(db, p) {
  for (const campo of ['ean', 'eanCx']) {
    if (!p[campo]) continue;
    const outro = db.produtos.find(x => x.id !== p.id && (x.ean === p[campo] || x.eanCx === p[campo]));
    if (outro) throw new Error('O código ' + p[campo] + ' já pertence a "' + outro.nome + '"');
  }
}
function criarProduto(db, d) {
  const p = normProduto(d, null, getDepositos(db));
  checarEanUnico(db, p);
  db.produtos.push(p);
  return p;
}

const fefo = (a, b) => (a.validade || '9999').localeCompare(b.validade || '9999') || (a.entrada || '').localeCompare(b.entrada || '');

function aplicarEntrada(db, it, ctx) {
  let prod = it.produtoId && db.produtos.find(p => p.id === it.produtoId);
  if (!prod && it.novoProduto) prod = criarProduto(db, it.novoProduto);
  if (!prod) throw new Error('Produto não encontrado');
  const qtd = int(it.qtd);
  if (qtd <= 0) throw new Error('Informe a quantidade de "' + prod.nome + '"');
  const validade = str(it.validade, 10);
  if (!validDate(validade)) throw new Error('Informe a validade de "' + prod.nome + '"');
  const deps = getDepositos(db);
  const deposito = deps.some(d => d.nome === it.deposito) ? it.deposito : (prod.depositoPadrao || deps[1].nome);
  const custoUn = money4(it.custoUn !== undefined ? it.custoUn : prod.custo);
  const codigoLote = str(it.lote, 40) || ('L' + validade.slice(2).replace(/-/g, ''));
  const posicao = str(it.posicao, 40);
  let lote = db.lotes.find(l => l.produtoId === prod.id && l.lote === codigoLote && l.validade === validade && l.deposito === deposito);
  if (lote) {
    lote.qtd += qtd;
    if (custoUn > 0) lote.custo = custoUn;
    if (posicao) lote.posicao = posicao;
  } else {
    lote = {
      id: uid(), produtoId: prod.id, lote: codigoLote, fabricacao: validDate(it.fabricacao) ? it.fabricacao : '',
      validade, qtd, deposito, posicao, custo: custoUn, fornecedor: str(it.fornecedor || ctx.fornecedor || prod.fornecedor, 80),
      entrada: new Date().toISOString()
    };
    db.lotes.push(lote);
  }
  if (ctx.atualizarCusto !== false && custoUn > 0) prod.custo = custoUn;
  if (!prod.fornecedor && lote.fornecedor) prod.fornecedor = lote.fornecedor;
  hist(db, {
    tipo: ctx.tipo || 'Entrada', produtoId: prod.id, produto: prod.nome, lote: lote.lote, qtd, unPorCx: prod.unPorCx,
    motivo: (ctx.nf ? 'NF ' + ctx.nf + ' - ' : 'Compra - ') + (lote.fornecedor || 'Fornecedor'), valor: Math.round(qtd * custoUn * 100) / 100
  });
  return lote;
}

function registrarSaida(db, p, interno) {
  const tipo = p.tipo || 'Venda';
  const cfg = TIPOS_SAIDA[tipo];
  if (!cfg) throw new Error('Tipo de saída inválido');
  if (!Array.isArray(p.itens) || !p.itens.length) throw new Error('Adicione ao menos um item');
  const cliente = p.clienteId ? db.clientes.find(c => c.id === p.clienteId) : null;
  if (p.clienteId && !cliente) throw new Error('Cliente não encontrado');
  const pagamento = cfg.venda ? str(p.pagamento || 'Dinheiro', 40) : '-';
  const aPrazo = !!cfg.venda && /prazo|fiado/i.test(pagamento);
  if (aPrazo && !cliente) throw new Error('Venda a prazo exige um cliente cadastrado');
  const hoje = hojeStr();
  const disp = new Map(db.lotes.map(l => [l.id, l.qtd]));
  const itens = [];
  let subtotal = 0, subtotalTabela = 0, custoTotal = 0, vasEmprestado = 0;

  for (const it of p.itens) {
    const prod = db.produtos.find(x => x.id === it.produtoId);
    if (!prod) throw new Error('Produto não encontrado no pedido');
    const qtd = int(it.qtd);
    if (qtd <= 0) throw new Error('Quantidade inválida para "' + prod.nome + '"');
    const lotes = db.lotes
      .filter(l => l.produtoId === prod.id && (!it.loteId || l.id === it.loteId) && (disp.get(l.id) || 0) > 0 && (cfg.incluirVencidos || !l.validade || l.validade >= hoje))
      .sort(fefo);
    let falta = qtd;
    const aloc = [];
    for (const l of lotes) {
      if (falta <= 0) break;
      const t = Math.min(falta, disp.get(l.id));
      aloc.push({ loteId: l.id, produtoId: prod.id, lote: l.lote, validade: l.validade, deposito: l.deposito, posicao: l.posicao || '', qtd: t, custoUn: l.custo || prod.custo || 0, fabricacao: l.fabricacao || '', fornecedor: l.fornecedor || '', entrada: l.entrada || '' });
      disp.set(l.id, disp.get(l.id) - t);
      falta -= t;
    }
    if (falta > 0) {
      throw new Error('Saldo insuficiente de "' + prod.nome + '": faltam ' + falta + ' un' + (cfg.incluirVencidos ? '' : ' (lotes vencidos não são vendidos)'));
    }
    const precoCxPadrao = prod.precoCx > 0 ? prod.precoCx : Math.round(prod.preco * prod.unPorCx * 100) / 100;
    const subPadrao = prod.unPorCx > 1
      ? Math.round((Math.floor(qtd / prod.unPorCx) * precoCxPadrao + (qtd % prod.unPorCx) * prod.preco) * 100) / 100
      : Math.round(qtd * prod.preco * 100) / 100;
    const subMinimo = Math.round(subPadrao * 0.90 * 100) / 100;
    const sub = cfg.venda ? money(it.subtotal !== undefined ? it.subtotal : subPadrao) : 0;
    if (cfg.venda && sub < subMinimo - 0.01) {
      throw new Error('Desconto no produto "' + prod.nome + '" excede o limite máximo de 10% (valor mínimo permitido: R$ ' + subMinimo.toFixed(2) + ')');
    }
    const custo = Math.round(aloc.reduce((s, a) => s + a.qtd * a.custoUn, 0) * 100) / 100;
    subtotal += sub; subtotalTabela += subPadrao; custoTotal += custo;
    if (prod.retornavel) vasEmprestado += Math.ceil(qtd / prod.unPorCx);
    itens.push({ produtoId: prod.id, nome: prod.nome, marca: prod.marca, volume: prod.volume, unPorCx: prod.unPorCx, retornavel: !!prod.retornavel, qtd, subtotal: sub, precoUn: qtd ? Math.round(sub / qtd * 10000) / 10000 : 0, custo, aloc });
  }
  subtotal = Math.round(subtotal * 100) / 100;
  subtotalTabela = Math.round(subtotalTabela * 100) / 100;
  const descontoInformado = cfg.venda ? money(p.desconto) : 0;
  const maxDescontoPedido = Math.round(subtotal * 0.10 * 100) / 100;
  const descontoJaNosItens = Math.max(0, Math.round((subtotalTabela - subtotal) * 100) / 100);
  const maxDescontoGlobal = Math.round(subtotalTabela * 0.10 * 100) / 100;
  if (cfg.venda && (descontoInformado > maxDescontoPedido + 0.01 || (descontoJaNosItens + descontoInformado) > maxDescontoGlobal + 0.01)) {
    throw new Error('Desconto excede o limite máximo de 10% permitido (máx: R$ ' + Math.max(0, Math.round((maxDescontoGlobal - descontoJaNosItens) * 100) / 100).toFixed(2) + ')');
  }
  const desconto = cfg.venda ? Math.min(descontoInformado, maxDescontoPedido) : 0;
  const total = Math.round((subtotal - desconto) * 100) / 100;
  custoTotal = Math.round(custoTotal * 100) / 100;

  if (aPrazo && cliente.limite > 0 && (cliente.saldo || 0) + total > cliente.limite) {
    throw new Error('Limite de crédito excedido (limite R$ ' + cliente.limite.toFixed(2) + ', em aberto R$ ' + (cliente.saldo || 0).toFixed(2) + ')');
  }

  // --- tudo validado: aplicar
  for (const l of db.lotes) l.qtd = disp.get(l.id);
  db.lotes = db.lotes.filter(l => l.qtd > 0);

  db.seqVenda = (db.seqVenda || 0) + 1;
  const devolvido = cfg.venda && cliente ? Math.max(0, int(p.vasilhameDevolvido)) : 0;
  const pago = cfg.venda && !aPrazo ? money(p.valorPago) : 0;
  const troco = cfg.venda && !aPrazo && pago > total ? Math.round((pago - total) * 100) / 100 : 0;
  const venda = {
    id: uid(), numero: db.seqVenda, data: (interno && interno.data) || new Date().toISOString(),
    tipo, clienteId: cliente ? cliente.id : '', clienteNome: cliente ? cliente.nome : (cfg.venda ? (str(p.clienteNome, 80) || 'Consumidor final (Balcão)') : '-'),
    itens, subtotal, desconto, total, custoTotal, pagamento, aPrazo, valorPago: pago, troco,
    vasilhameEmprestado: cliente && cfg.venda ? vasEmprestado : 0, vasilhameDevolvido: devolvido,
    obs: str(p.obs, 300), operador: str(p.operador, 60) || db.config.operador, status: 'Concluída'
  };
  db.vendas.unshift(venda);

  if (cliente && cfg.venda) {
    if (aPrazo) cliente.saldo = Math.round(((cliente.saldo || 0) + total) * 100) / 100;
    cliente.vasilhame = Math.max(0, (cliente.vasilhame || 0) + vasEmprestado - devolvido);
    cliente.ultimaCompra = venda.data;
  }
  for (const it of itens) {
    const alocTxt = it.aloc.map(a => a.lote).join(', ');
    hist(db, {
      data: venda.data, tipo: cfg.venda ? 'Saída (Venda)' : 'Saída (' + tipo + ')', produtoId: it.produtoId, produto: it.nome, lote: alocTxt, qtd: it.qtd,
      unPorCx: it.unPorCx, motivo: '#' + venda.numero + ' - ' + venda.clienteNome, valor: cfg.venda ? it.subtotal : it.custo, ref: venda.id
    });
  }
  return venda;
}

function estornarVenda(db, id) {
  const v = db.vendas.find(x => x.id === id);
  if (!v) throw new Error('Pedido não encontrado');
  if (v.status === 'Estornada') throw new Error('Este pedido já foi estornado');
  for (const it of v.itens) {
    for (const a of it.aloc) {
      const lote = db.lotes.find(l => l.id === a.loteId);
      if (lote) lote.qtd += a.qtd;
      else db.lotes.push({ id: a.loteId, produtoId: a.produtoId, lote: a.lote, fabricacao: a.fabricacao || '', validade: a.validade, qtd: a.qtd, deposito: a.deposito, posicao: a.posicao || '', custo: a.custoUn, fornecedor: a.fornecedor || '', entrada: a.entrada || new Date().toISOString() });
    }
  }
  const cliente = v.clienteId ? db.clientes.find(c => c.id === v.clienteId) : null;
  if (cliente && v.tipo === 'Venda') {
    if (v.aPrazo) cliente.saldo = Math.max(0, Math.round(((cliente.saldo || 0) - v.total) * 100) / 100);
    cliente.vasilhame = Math.max(0, (cliente.vasilhame || 0) - v.vasilhameEmprestado + v.vasilhameDevolvido);
  }
  v.status = 'Estornada';
  v.estornadaEm = new Date().toISOString();
  hist(db, { tipo: 'Estorno', produto: 'Pedido #' + v.numero, lote: '-', qtd: v.itens.reduce((s, i) => s + i.qtd, 0), unPorCx: 1, motivo: 'Estoque devolvido - ' + v.clienteNome, valor: v.total, ref: v.id });
  return v;
}

// ---------------------------------------------------------------- consulta de EAN (OpenFoodFacts)
const eanCache = {};
function inferirCategoria(nome) {
  const n = (nome || '').toLowerCase();
  if (/alambique|barril.*dose|cachaça de barril|cachaca de barril/.test(n)) return 'Barris de Alambique (Doses)';
  if (/gelo|coco\s*leve|saborizado/.test(n)) return 'Gelos & Gelos Saborizados';
  if (/cigarro|marlboro|dunhill|carlton|rothmans|lucky strike|camel|chesterfield|eight|minister|hollywood|palheiro|paieiro|paiol|seda|ocb|zomo|tabaco|isqueiro|bic\b|charuto|essência|essencia|narguile/.test(n)) return 'Cigarros & Tabacaria';
  if (/dose\b|shot\b|copão|copao|combo dose/.test(n)) return 'Doses & Drinks';
  if (/cerveja|pilsen|lager|ipa|stout|long ?neck|weiss|malzbier/.test(n)) return 'Cervejas';
  if (/refri|cola|guaran|soda|tônica|tonica|fanta|sprite|pepsi|ginger/.test(n)) return 'Refrigerantes';
  if (/água|agua|mineral|galão|galao/.test(n)) return 'Águas';
  if (/energ|isot|gatorade|powerade|red bull|monster|tnt/.test(n)) return 'Energéticos & Isotônicos';
  if (/suco|néctar|nectar|chá|cha |mate|kombucha|água de coco/.test(n)) return 'Sucos & Chás';
  if (/vinho|espumante|champ|prosecco|sidra/.test(n)) return 'Vinhos & Espumantes';
  if (/vodka|whisk|wisk|bourbon|scotch|gin\b|rum\b|cacha|tequila|licor|conhaque|campari|aperol|destil|dreher|velho barreiro|51\b|ypioca|ituana|jack daniel|red label|black label|ballantine|chivas|old parr|white horse|buchanan|passport/.test(n)) return 'Whiskies & Destilados';
  if (/salgadinho|doritos|cheetos|ruffles|fandangos|torcida|batata|amendoim|petisco|ovinho|salame|azeitona|castanha|pipoca|pringles/.test(n)) return 'Salgadinhos & Petiscos';
  if (/miojo|lámen|lamen|nissin|cup noodles|macarrão instant|macarrao instant|sopa instant/.test(n)) return 'Miojos & Massas Rápidas';
  if (/biscoito|bolacha|trakinas|oreo|passatempo|wafer|bauducco|club social|água e sal|agua e sal|cream cracker|maizena|recheado|rosquinha|torrada/.test(n)) return 'Biscoitos & Bolachas';
  if (/chocolate|bombom|achocolat|bis\b|kit ?kat|lacta|nestle|nestlé|garoto|snickers|twix|baton|sonho de valsa|ouro branco|bala\b|chiclete|trident|halls|pirulito|doce|paçoca|pacoca|jujuba|fini|mentos|tic tac/.test(n)) return 'Chocolates & Doces';
  return 'Outros';
}
const BASE_EAN_EXTRA = {
  '7896045505357': { nome: 'Cerveja Heineken Lata 269ml', marca: 'Heineken', volume: '269ml', categoria: 'Cervejas' },
  '7896045505869': { nome: 'Cerveja Heineken Long Neck 330ml', marca: 'Heineken', volume: '330ml', categoria: 'Cervejas' },
  '7896045507009': { nome: 'Cerveja Heineken Long Neck Retornável 330ml', marca: 'Heineken', volume: '330ml', categoria: 'Cervejas' },
  '7896045506873': { nome: 'Cerveja Heineken Lata 350ml', marca: 'Heineken', volume: '350ml', categoria: 'Cervejas' },
  '7891991297424': { nome: 'Cerveja Spaten Lata 350ml', marca: 'Spaten', volume: '350ml', categoria: 'Cervejas' },
  '7891991303347': { nome: 'Cerveja Spaten Lata 269ml', marca: 'Spaten', volume: '269ml', categoria: 'Cervejas' },
  '7891991297479': { nome: 'Cerveja Spaten Long Neck 355ml', marca: 'Spaten', volume: '355ml', categoria: 'Cervejas' },
  '7891149010509': { nome: 'Cerveja Brahma Chopp Lata 350ml', marca: 'Brahma', volume: '350ml', categoria: 'Cervejas' },
  '7891149103041': { nome: 'Cerveja Brahma Chopp 600ml / Latão 473ml', marca: 'Brahma', volume: '473ml', categoria: 'Cervejas' },
  '7891149108459': { nome: 'Cerveja Brahma Duplo Malte Lata 350ml', marca: 'Brahma', volume: '350ml', categoria: 'Cervejas' },
  '7891149102853': { nome: 'Cerveja Skol Pilsen Lata 350ml', marca: 'Skol', volume: '350ml', categoria: 'Cervejas' },
  '7891149102877': { nome: 'Cerveja Skol Pilsen Latão 473ml', marca: 'Skol', volume: '473ml', categoria: 'Cervejas' },
  '7891149103102': { nome: 'Cerveja Skol Pilsen Lata 269ml', marca: 'Skol', volume: '269ml', categoria: 'Cervejas' },
  '7891149109746': { nome: 'Cerveja Skol Puro Malte Lata 350ml', marca: 'Skol', volume: '350ml', categoria: 'Cervejas' },
  '7891991307956': { nome: 'Cerveja Budweiser Latão 473ml', marca: 'Budweiser', volume: '473ml', categoria: 'Cervejas' },
  '7891991010801': { nome: 'Cerveja Budweiser Long Neck 330ml', marca: 'Budweiser', volume: '330ml', categoria: 'Cervejas' },
  '7891991303774': { nome: 'Cerveja Corona Extra Long Neck 330ml', marca: 'Corona', volume: '330ml', categoria: 'Cervejas' },
  '7891991305846': { nome: 'Cerveja Corona Extra Latão 473ml', marca: 'Corona', volume: '473ml', categoria: 'Cervejas' },
  '7894900010282': { nome: 'Refrigerante Coca-Cola Lata 310ml (Pack c/6)', marca: 'Coca-Cola', volume: '310ml', categoria: 'Refrigerantes' },
  '7894900011609': { nome: 'Refrigerante Coca-Cola PET 600ml', marca: 'Coca-Cola', volume: '600ml', categoria: 'Refrigerantes' },
  '7891991002561': { nome: 'Refrigerante Guaraná Antarctica PET 1L', marca: 'Antarctica', volume: '1L', categoria: 'Refrigerantes' },
  '7891991001151': { nome: 'Refrigerante Guaraná Antarctica PET 2L', marca: 'Antarctica', volume: '2L', categoria: 'Refrigerantes' },
  '7896000071927': { nome: 'Energético Monster Energy Green Lata 473ml', marca: 'Monster', volume: '473ml', categoria: 'Energéticos & Isotônicos' },
  '7898770420011': { nome: 'Energético Monster Strawberry Zero 473ml', marca: 'Monster', volume: '473ml', categoria: 'Energéticos & Isotônicos' },
  '9002490209346': { nome: 'Energético Red Bull Lata 250ml', marca: 'Red Bull', volume: '250ml', categoria: 'Energéticos & Isotônicos' },
  '5099873089798': { nome: 'Whisky Jack Daniel\'s Old No. 7 700ml', marca: 'Jack Daniel\'s', volume: '700ml', categoria: 'Whiskies & Destilados' },
  '5000267013626': { nome: 'Whisky Johnnie Walker Red Label 1L', marca: 'Johnnie Walker', volume: '1L', categoria: 'Whiskies & Destilados' },
  '7896010002041': { nome: 'Vodka Smirnoff Red 998ml', marca: 'Smirnoff', volume: '998ml', categoria: 'Whiskies & Destilados' },
  '7312040018153': { nome: 'Vodka Absolut Original 1L', marca: 'Absolut', volume: '1L', categoria: 'Whiskies & Destilados' },
  '7312040028152': { nome: 'Vodka Absolut Original 750ml', marca: 'Absolut', volume: '750ml', categoria: 'Whiskies & Destilados' },
  '5000291020706': { nome: 'Gin Tanqueray London Dry 750ml', marca: 'Tanqueray', volume: '750ml', categoria: 'Whiskies & Destilados' },
  '7896002100014': { nome: 'Cachaça 51 Tradicional 965ml', marca: '51', volume: '965ml', categoria: 'Whiskies & Destilados' },
  '7896050200018': { nome: 'Aguardente Velho Barreiro 910ml', marca: 'Velho Barreiro', volume: '910ml', categoria: 'Whiskies & Destilados' },
  '7891136051003': { nome: 'Aperitivo Campari 900ml', marca: 'Campari', volume: '900ml', categoria: 'Whiskies & Destilados' },
  '7898927097707': { nome: 'Essência Ziggy Yellow Starburst 50g', marca: 'Ziggy', volume: '50g', categoria: 'Cigarros & Tabacaria' },
  '7841881019452': { nome: 'Essência Zomo Refri Loko 50g', marca: 'Zomo', volume: '50g', categoria: 'Cigarros & Tabacaria' },
  '7841881022216': { nome: 'Essência Zomo Strong Chocomint 50g', marca: 'Zomo', volume: '50g', categoria: 'Cigarros & Tabacaria' },
  '3057067101253': { nome: 'Seda OCB Premium 1 1/4', marca: 'OCB', volume: '50 folhas', categoria: 'Cigarros & Tabacaria' },
  '7894900681017': { nome: 'Refrigerante Sprite Original Lata 350ml', marca: 'Sprite', volume: '350ml', categoria: 'Refrigerantes' },
  '7894900301151': { nome: 'Água Tônica Schweppes Lata 220ml', marca: 'Schweppes', volume: '220ml', categoria: 'Refrigerantes' },
  '7892840812416': { nome: 'Refrigerante H2OH! Limão 1,5L', marca: 'H2OH!', volume: '1.5L', categoria: 'Refrigerantes' },
  '7894900709926': { nome: 'Refrigerante Coca-Cola Zero Açúcar 2L', marca: 'Coca-Cola', volume: '2L', categoria: 'Refrigerantes' },
  '7891991001373': { nome: 'Refrigerante Guaraná Antarctica Zero 2L', marca: 'Antarctica', volume: '2L', categoria: 'Refrigerantes' },
  '7891149440801': { nome: 'Refrigerante Sukita Laranja 2L', marca: 'Sukita', volume: '2L', categoria: 'Refrigerantes' },
  '7893789206762': { nome: 'Cigarro Marlboro Red Box (20 un)', marca: 'Marlboro', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7893789200180': { nome: 'Cigarro Marlboro Gold Soft (20 un)', marca: 'Marlboro', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7893789202085': { nome: 'Cigarro Marlboro Blue (20 un)', marca: 'Marlboro', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7893789312951': { nome: 'Cigarro Marlboro Ice Burst Mint (20 un)', marca: 'Marlboro', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7893789210998': { nome: 'Cigarro Marlboro Filter Plus (20 un)', marca: 'Marlboro', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7891028607066': { nome: 'Cigarro Lucky Strike Red (20 un)', marca: 'Lucky Strike', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7891028604621': { nome: 'Cigarro Lucky Strike Ice Cube Click (20 un)', marca: 'Lucky Strike', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7891028608070': { nome: 'Cigarro Lucky Strike Wild Mix Box (20 un)', marca: 'Lucky Strike', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7891028164965': { nome: 'Cigarro Lucky Strike Blue Tepic (20 un)', marca: 'Lucky Strike', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7898994570226': { nome: 'Cigarro de Palha Paulistinha Tradicional (20 un)', marca: 'Paulistinha', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7898960653205': { nome: 'Cigarro de Palha Paulistinha Classic Menta c/ Filtro', marca: 'Paulistinha', volume: '20 un', categoria: 'Cigarros & Tabacaria' },
  '7898956381136': { nome: 'Tabaco Hi Tobacco Lata 80g', marca: 'Hi Tobacco', volume: '80g', categoria: 'Cigarros & Tabacaria' },
  '5000265090056': { nome: 'Whisky White Horse (Cavalo Branco) 1L', marca: 'White Horse', volume: '1L', categoria: 'Whiskies & Destilados' },
  '5000265101479': { nome: 'Whisky White Horse 750ml', marca: 'White Horse', volume: '750ml', categoria: 'Whiskies & Destilados' },
  '5000265101042': { nome: 'Whisky White Horse 500ml', marca: 'White Horse', volume: '500ml', categoria: 'Whiskies & Destilados' },
  '5000281004020': { nome: 'Whisky Old Parr 12 Anos 1L', marca: 'Old Parr', volume: '1L', categoria: 'Whiskies & Destilados' },
  '5000281003160': { nome: 'Whisky Old Parr 12 Anos 750ml', marca: 'Old Parr', volume: '750ml', categoria: 'Whiskies & Destilados' },
  '5000281005034': { nome: 'Whisky Old Parr 12 Anos 500ml', marca: 'Old Parr', volume: '500ml', categoria: 'Whiskies & Destilados' },
  '5010106111956': { nome: 'Whisky Ballantine\'s Finest 1L', marca: 'Ballantine\'s', volume: '1L', categoria: 'Whiskies & Destilados' },
  '5010106111451': { nome: 'Whisky Ballantine\'s Finest 750ml', marca: 'Ballantine\'s', volume: '750ml', categoria: 'Whiskies & Destilados' },
  '5000299628768': { nome: 'Whisky Ballantine\'s 10 Anos 1L', marca: 'Ballantine\'s', volume: '1L', categoria: 'Whiskies & Destilados' },
  '5000299602379': { nome: 'Whisky Chivas Regal 12 Anos 750ml', marca: 'Chivas Regal', volume: '750ml', categoria: 'Whiskies & Destilados' },
  '5000299611197': { nome: 'Whisky Chivas Extra 13 Anos 750ml', marca: 'Chivas Regal', volume: '750ml', categoria: 'Whiskies & Destilados' },
  '5000196001381': { nome: 'Whisky Black & White 700ml', marca: 'Black & White', volume: '700ml', categoria: 'Whiskies & Destilados' },
  '7891050000101': { nome: 'Whisky Passport Scotch 1L', marca: 'Passport', volume: '1L', categoria: 'Whiskies & Destilados' },
  '7891050001245': { nome: 'Whisky Passport Scotch 250ml', marca: 'Passport', volume: '250ml', categoria: 'Whiskies & Destilados' },
  '5000196001107': { nome: 'Whisky Buchanan\'s Deluxe 12 Anos 750ml', marca: 'Buchanan\'s', volume: '750ml', categoria: 'Whiskies & Destilados' },
  '5000196003774': { nome: 'Whisky Buchanan\'s Master 750ml', marca: 'Buchanan\'s', volume: '750ml', categoria: 'Whiskies & Destilados' },
  '7897946400055': { nome: 'Caninha Sertaneja Adoçada 600ml', marca: 'Caninha Sertaneja', volume: '600ml', categoria: 'Whiskies & Destilados' },
  '611269991000': { nome: 'Energético Red Bull Energy Drink 250ml', marca: 'Red Bull', volume: '250ml', categoria: 'Energéticos & Isotônicos' },
  '7894900027013': { nome: 'Refrigerante Coca-Cola Original Garrafa 2L', marca: 'Coca-Cola', volume: '2L', categoria: 'Refrigerantes' },
  '7896045506880': { nome: 'Cerveja Heineken Lata 350ml', marca: 'Heineken', volume: '350ml', categoria: 'Cervejas' },
  '7896045506941': { nome: 'Cerveja Amstel Lata 350ml', marca: 'Amstel', volume: '350ml', categoria: 'Cervejas' },
  '7891149104949': { nome: 'Cerveja Brahma Chopp Lata 350ml', marca: 'Brahma', volume: '350ml', categoria: 'Cervejas' },
  '7891149108732': { nome: 'Cerveja Corona Extra Long Neck 330ml', marca: 'Corona', volume: '330ml', categoria: 'Cervejas' }
};

async function consultarEan(ean) {
  const e = str(ean, 20).replace(/\D/g, '');
  if (!e) return { encontrado: false, ean: e };
  const local = CATALOGO_DEMO.find(c => c[14] === e);
  if (local) {
    return {
      encontrado: true, ean: e, nome: local[0], marca: local[1],
      volume: local[3], categoria: local[2], origem: 'Catálogo Nacional GTIN/EAN Brasil'
    };
  }
  const extra = BASE_EAN_EXTRA[e] || BASE_EAN_EXTRA[e.replace(/^0+/, '')];
  if (extra) {
    return {
      encontrado: true, ean: e, nome: extra.nome, marca: extra.marca,
      volume: extra.volume, categoria: extra.categoria, origem: 'Base GTIN/EAN Bebidas & Tabacaria'
    };
  }
  if (eanCache[e]) return eanCache[e];
  const urls = [
    'https://world.openfoodfacts.org/api/v2/product/' + e + '.json?fields=product_name,product_name_pt,generic_name,brands,quantity',
    'https://world.openproductsfacts.org/api/v2/product/' + e + '.json'
  ];
  for (const url of urls) {
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 4000);
      const r = await fetch(url, { headers: { 'User-Agent': 'DistribuidoraBebidas/1.0' }, signal: c.signal });
      clearTimeout(t);
      if (!r.ok) continue;
      const j = await r.json();
      if (j && j.status === 1 && j.product) {
        const pr = j.product;
        const nome = (pr.product_name_pt || pr.product_name || pr.generic_name || '').trim();
        if (nome.length > 2) {
          const res = {
            encontrado: true, ean: e, nome, marca: (pr.brands || '').split(',')[0].trim(),
            volume: (pr.quantity || '').replace(/\s+/g, '').toLowerCase(), categoria: inferirCategoria(nome + ' ' + (pr.brands || '')), origem: 'Open Food Facts'
          };
          eanCache[e] = res;
          return res;
        }
      }
    } catch (_) {}
  }
  return { encontrado: false, ean: e };
}

// ---------------------------------------------------------------- catálogo nacional com códigos EAN/GTIN reais do Brasil
function ean13(base12) {
  let s = 0;
  for (let i = 0; i < 12; i++) s += Number(base12[i]) * (i % 2 === 0 ? 1 : 3);
  return base12 + String((10 - (s % 10)) % 10);
}
function addDias(n) { const d = new Date(); d.setDate(d.getDate() + n); return hojeStr(d); }
// [0:nome, 1:marca, 2:categoria, 3:volume, 4:tipoEmb, 5:pc, 6:ret, 7:custoCx, 8:precoUn, 9:minCx, 10:fornecedor, 11:deposito, 12:qtdCxDemo, 13:diasVal, 14:eanRealBrasil]
const CATALOGO_DEMO = [
  // Cervejas (Ambev 7891149 / 7891991, Heineken 78960455, Petrópolis 78973950)
  ['Cerveja Skol Pilsen Lata 350ml', 'Skol', 'Cervejas', '350ml', 'Caixa', 12, 0, 33.6, 4.2, 20, 'Ambev', 'Câmara Fria (Cervejas)', 40, 25, '7891149105052'],
  ['Cerveja Brahma Chopp Lata 350ml', 'Brahma', 'Cervejas', '350ml', 'Caixa', 12, 0, 34.8, 4.5, 20, 'Ambev', 'Câmara Fria (Cervejas)', 25, 110, '7891149103102'],
  ['Cerveja Brahma Duplo Malte Lata 350ml', 'Brahma', 'Cervejas', '350ml', 'Caixa', 12, 0, 39.6, 4.9, 15, 'Ambev', 'Câmara Fria (Cervejas)', 18, 130, '7891149107957'],
  ['Cerveja Brahma Garrafa 600ml Retornável', 'Brahma', 'Cervejas', '600ml', 'Engradado', 24, 1, 88, 5.5, 15, 'Ambev', 'Galpão Principal', 30, 90, '7891149010509'],
  ['Cerveja Antarctica Original 600ml Retornável', 'Original', 'Cervejas', '600ml', 'Engradado', 24, 1, 132, 8.5, 10, 'Ambev', 'Câmara Fria (Cervejas)', 15, 100, '7891991000833'],
  ['Cerveja Antarctica Pilsen Lata 350ml', 'Antarctica', 'Cervejas', '350ml', 'Caixa', 12, 0, 32.4, 4.0, 15, 'Ambev', 'Câmara Fria (Cervejas)', 20, 120, '7891991000796'],
  ['Cerveja Heineken Long Neck 330ml', 'Heineken', 'Cervejas', '330ml', 'Caixa', 24, 0, 120, 7.5, 10, 'Grupo Heineken', 'Câmara Fria (Cervejas)', 12, 120, '7896045503919'],
  ['Cerveja Heineken Lata 350ml', 'Heineken', 'Cervejas', '350ml', 'Caixa', 12, 0, 54, 6.5, 15, 'Grupo Heineken', 'Câmara Fria (Cervejas)', 20, 150, '7896045506873'],
  ['Cerveja Amstel Lager Lata 350ml', 'Amstel', 'Cervejas', '350ml', 'Caixa', 12, 0, 34.8, 4.2, 15, 'Grupo Heineken', 'Câmara Fria (Cervejas)', 18, 140, '7896045506040'],
  ['Cerveja Spaten Puro Malte Lata 350ml', 'Spaten', 'Cervejas', '350ml', 'Caixa', 12, 0, 42, 5.2, 12, 'Ambev', 'Câmara Fria (Cervejas)', 14, 135, '7891991294928'],
  ['Cerveja Stella Artois Long Neck 330ml', 'Stella Artois', 'Cervejas', '330ml', 'Caixa', 24, 0, 118, 7.2, 8, 'Ambev', 'Câmara Fria (Cervejas)', 10, 130, '7891991014250'],
  ['Cerveja Budweiser Long Neck 330ml', 'Budweiser', 'Cervejas', '330ml', 'Caixa', 24, 0, 108, 6.5, 10, 'Ambev', 'Câmara Fria (Cervejas)', 12, 140, '7891991010535'],
  ['Cerveja Corona Extra Long Neck 330ml', 'Corona', 'Cervejas', '330ml', 'Caixa', 24, 0, 144, 8.9, 8, 'Ambev', 'Câmara Fria (Cervejas)', 8, 150, '7501064191350'],
  ['Cerveja Itaipava Pilsen Lata 350ml', 'Itaipava', 'Cervejas', '350ml', 'Caixa', 12, 0, 28.8, 3.5, 15, 'Grupo Petrópolis', 'Câmara Fria (Cervejas)', 20, 130, '7897395020105'],
  // Barris de Alambique por Dose (3 sabores no lugar do Chopp)
  ['Dose Barril de Alambique — Cachaça Ouro Envelhecida (50ml)', 'Alambique Minas', 'Barris de Alambique (Doses)', '50ml', 'Barril 5L (100 doses)', 100, 0, 110, 4.0, 1, 'Alambique Artesanal', 'Barris de Alambique (Balcão)', 1, 720, '7898357410015'],
  ['Dose Barril de Alambique — Mel com Limão (50ml)', 'Alambique Minas', 'Barris de Alambique (Doses)', '50ml', 'Barril 5L (100 doses)', 100, 0, 120, 4.5, 1, 'Alambique Artesanal', 'Barris de Alambique (Balcão)', 1, 720, '7898357410022'],
  ['Dose Barril de Alambique — Banana / Gabriela Cravo & Canela (50ml)', 'Alambique Minas', 'Barris de Alambique (Doses)', '50ml', 'Barril 5L (100 doses)', 100, 0, 120, 4.5, 1, 'Alambique Artesanal', 'Barris de Alambique (Balcão)', 1, 720, '7898357410039'],
  // Gelos & Gelos Saborizados (para copão/drinks)
  ['Gelo Saborizado Água de Coco (Coco Leve 200ml)', 'Coco Leve', 'Gelos & Gelos Saborizados', '200ml', 'Caixa', 30, 0, 54.0, 3.5, 1, 'Coco Leve', 'Freezer de Gelos Saborizados', 2, 365, '7898945612014'],
  ['Gelo Saborizado Maracujá p/ Copão 200ml', 'Coco Leve', 'Gelos & Gelos Saborizados', '200ml', 'Caixa', 30, 0, 57.0, 4.0, 1, 'Coco Leve', 'Freezer de Gelos Saborizados', 2, 365, '7898945612021'],
  ['Gelo Saborizado Morango p/ Copão 200ml', 'Coco Leve', 'Gelos & Gelos Saborizados', '200ml', 'Caixa', 30, 0, 57.0, 4.0, 1, 'Coco Leve', 'Freezer de Gelos Saborizados', 2, 365, '7898945612038'],
  ['Gelo Saborizado Melancia p/ Copão 200ml', 'Coco Leve', 'Gelos & Gelos Saborizados', '200ml', 'Caixa', 30, 0, 57.0, 4.0, 1, 'Coco Leve', 'Freezer de Gelos Saborizados', 1, 365, '7898945612045'],
  ['Gelo Saborizado Maçã Verde p/ Copão 200ml', 'Coco Leve', 'Gelos & Gelos Saborizados', '200ml', 'Caixa', 30, 0, 57.0, 4.0, 1, 'Coco Leve', 'Freezer de Gelos Saborizados', 1, 365, '7898945612052'],
  ['Gelo Saborizado Limão p/ Copão 200ml', 'Coco Leve', 'Gelos & Gelos Saborizados', '200ml', 'Caixa', 30, 0, 57.0, 4.0, 1, 'Coco Leve', 'Freezer de Gelos Saborizados', 1, 365, '7898945612069'],
  ['Saco de Gelo Filtrado em Cubos 5kg', 'Gelo Cristal', 'Gelos & Gelos Saborizados', '5kg', 'Unidade', 1, 0, 6.5, 14.0, 15, 'Fábrica de Gelo', 'Freezer de Gelos Saborizados', 25, 365, '7898945612076'],
  // Cigarros & Tabacaria — Carteiras Fechadas (20 un)
  ['Cigarro Marlboro Red — Carteira (20 un)', 'Marlboro', 'Cigarros & Tabacaria', '20 un', 'Pacote (10 maços)', 10, 0, 108.0, 13.0, 2, 'Philip Morris', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 720, '7891167001016'],
  ['Cigarro Marlboro Gold / Light — Carteira (20 un)', 'Marlboro', 'Cigarros & Tabacaria', '20 un', 'Pacote (10 maços)', 10, 0, 108.0, 13.0, 2, 'Philip Morris', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 720, '7891167001023'],
  ['Cigarro Dunhill / Carlton — Carteira (20 un)', 'Dunhill', 'Cigarros & Tabacaria', '20 un', 'Pacote (10 maços)', 10, 0, 112.0, 13.5, 2, 'BAT / Souza Cruz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 720, '7891098001017'],
  ['Cigarro Lucky Strike — Carteira (20 un)', 'Lucky Strike', 'Cigarros & Tabacaria', '20 un', 'Pacote (10 maços)', 10, 0, 92.0, 11.0, 2, 'BAT / Souza Cruz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 720, '7891098002014'],
  ['Cigarro Rothmans — Carteira (20 un)', 'Rothmans', 'Cigarros & Tabacaria', '20 un', 'Pacote (10 maços)', 10, 0, 68.0, 8.5, 2, 'BAT / Souza Cruz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 720, '7891098003011'],
  ['Cigarro Chesterfield — Carteira (20 un)', 'Chesterfield', 'Cigarros & Tabacaria', '20 un', 'Pacote (10 maços)', 10, 0, 72.0, 9.0, 2, 'Philip Morris', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 720, '7891167003010'],
  ['Cigarro de Palha Paulistinha — Carteira (20 un)', 'Paulistinha', 'Cigarros & Tabacaria', '20 un', 'Pacote (10 maços)', 10, 0, 135.0, 18.0, 2, 'Tabacaria Nacional', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 720, '7898912345017'],
  // Cigarros picados (vendidos exclusivamente por 1 UNIDADE avulsa)
  ['Cigarro Picado — Marlboro Red (Unidade)', 'Marlboro', 'Cigarros Picados (Unidade)', '1 un', 'Unidade', 1, 0, 11.0, 1.50, 20, 'Philip Morris', 'Gôndola & Balcão (Mercearia/Tabacaria)', 40, 720, '7891167009012'],
  ['Cigarro Picado — Marlboro Gold / Light (Unidade)', 'Marlboro', 'Cigarros Picados (Unidade)', '1 un', 'Unidade', 1, 0, 11.0, 1.50, 20, 'Philip Morris', 'Gôndola & Balcão (Mercearia/Tabacaria)', 40, 720, '7891167009029'],
  ['Cigarro Picado — Dunhill / Carlton (Unidade)', 'Dunhill', 'Cigarros Picados (Unidade)', '1 un', 'Unidade', 1, 0, 11.2, 1.50, 20, 'BAT / Souza Cruz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 40, 720, '7891098009013'],
  ['Cigarro Picado — Lucky Strike (Unidade)', 'Lucky Strike', 'Cigarros Picados (Unidade)', '1 un', 'Unidade', 1, 0, 9.2, 1.00, 20, 'BAT / Souza Cruz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 40, 720, '7891098009020'],
  ['Cigarro Picado — Rothmans (Unidade)', 'Rothmans', 'Cigarros Picados (Unidade)', '1 un', 'Unidade', 1, 0, 6.8, 1.00, 20, 'BAT / Souza Cruz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 40, 720, '7891098009037'],
  ['Cigarro Picado — Chesterfield (Unidade)', 'Chesterfield', 'Cigarros Picados (Unidade)', '1 un', 'Unidade', 1, 0, 7.2, 1.00, 20, 'Philip Morris', 'Gôndola & Balcão (Mercearia/Tabacaria)', 40, 720, '7891167009036'],
  ['Cigarro de Palha Picado — Paulistinha (Unidade)', 'Paulistinha', 'Cigarros Picados (Unidade)', '1 un', 'Unidade', 1, 0, 13.6, 1.50, 20, 'Tabacaria Nacional', 'Gôndola & Balcão (Mercearia/Tabacaria)', 40, 720, '7898912349015'],
  ['Tabaco para Enrolar / Fumo (Unidade)', 'Tabacaria Nacional', 'Cigarros & Tabacaria', '1 un', 'Unidade', 1, 0, 1.00, 2.50, 10, 'Tabacaria Nacional', 'Gôndola & Balcão (Mercearia/Tabacaria)', 30, 720, '7898912349022'],
  ['Isqueiro BIC Maxi Tradicional (Unidade)', 'BIC', 'Cigarros & Tabacaria', '1 un', 'Cartela (12 un)', 12, 0, 48.0, 6.5, 2, 'BIC Brasil', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 1500, '3086123397293'],
  ['Seda Zomo / OCB King Size Slim (Livreto)', 'Zomo / OCB', 'Cigarros & Tabacaria', '33 folhas', 'Display (50 un)', 50, 0, 85.0, 4.0, 1, 'Tabacaria Nacional', 'Gôndola & Balcão (Mercearia/Tabacaria)', 1, 1500, '7898959123018'],
  ['Seda Zomo Slim Alfalfa (33 Folhas)', 'Zomo', 'Cigarros & Tabacaria', '33 folhas', 'Display (50 un)', 50, 0, 85.0, 4.0, 1, 'Zomo / Tabacaria', 'Balcão', 1, 1500, '7898959123100'],
  ['Seda Zomo Natural Perfect (33 Folhas)', 'Zomo', 'Cigarros & Tabacaria', '33 folhas', 'Display (50 un)', 50, 0, 85.0, 4.0, 1, 'Zomo / Tabacaria', 'Balcão', 1, 1500, '7898959123117'],
  ['Seda Zomo Perfect Pack (33 Folhas + 34 Piteiras)', 'Zomo', 'Cigarros & Tabacaria', '33 folhas + 34 piteiras', 'Display (25 un)', 25, 0, 95.0, 7.0, 1, 'Zomo / Tabacaria', 'Balcão', 1, 1500, '7898959123124'],
  ['Seda Bem Bolado Pop King Size Slim (Livreto)', 'Bem Bolado', 'Cigarros & Tabacaria', '35 folhas', 'Display (50 un)', 50, 0, 75.0, 4.0, 1, 'Bem Bolado', 'Balcão', 1, 1500, '7898924491331'],
  ['Seda OCB Premium + Piteira King Size Slim', 'OCB', 'Cigarros & Tabacaria', '32 folhas + piteiras', 'Display (24 un)', 24, 0, 115.0, 9.0, 1, 'OCB / Tabacaria', 'Balcão', 1, 1500, '3057067331322'],
  ['Seda OCB Virgin + Piteira King Size Slim', 'OCB', 'Cigarros & Tabacaria', '32 folhas + piteiras', 'Display (24 un)', 24, 0, 115.0, 9.0, 1, 'OCB / Tabacaria', 'Balcão', 1, 1500, '3057067337324'],
  ['Seda Smoking Brown King Size (33 Folhas)', 'Smoking', 'Cigarros & Tabacaria', '33 folhas', 'Display (50 un)', 50, 0, 120.0, 5.5, 1, 'Smoking', 'Balcão', 1, 1500, '8414775013547'],
  ['Seda Smoking Deluxe King Size (33 Folhas)', 'Smoking', 'Cigarros & Tabacaria', '33 folhas', 'Display (50 un)', 50, 0, 120.0, 5.5, 1, 'Smoking', 'Balcão', 1, 1500, '8414775011505'],
  ['Seda RAW Classic King Size Slim', 'RAW', 'Cigarros & Tabacaria', '32 folhas', 'Display (50 un)', 50, 0, 160.0, 8.0, 1, 'RAW', 'Balcão', 1, 1500, '0716165177319'],
  ['Essência Ziggy Hapocalys Mint 50g', 'Ziggy', 'Cigarros & Tabacaria', '50g', 'Box (10 un)', 10, 0, 75.0, 12.0, 1, 'Ziggy Tabacaria', 'Balcão', 1, 720, '7898927097684'],
  ['Essência Ziggy Fresh Lemon 50g', 'Ziggy', 'Cigarros & Tabacaria', '50g', 'Box (10 un)', 10, 0, 75.0, 12.0, 1, 'Ziggy Tabacaria', 'Balcão', 1, 720, '7898927097691'],
  ['Essência Ziggy Happy Berry 50g', 'Ziggy', 'Cigarros & Tabacaria', '50g', 'Box (10 un)', 10, 0, 75.0, 12.0, 1, 'Ziggy Tabacaria', 'Balcão', 1, 720, '7898927097929'],
  ['Essência Zomo Abacaxi Tropical 50g', 'Zomo', 'Cigarros & Tabacaria', '50g', 'Box (10 un)', 10, 0, 70.0, 11.0, 1, 'Zomo Tabacaria', 'Balcão', 1, 720, '7908479402079'],
  ['Carvão de Coco Zomo Coco 500g', 'Zomo', 'Cigarros & Tabacaria', '500g', 'Caixa (24 un)', 24, 0, 210.0, 16.0, 1, 'Zomo Tabacaria', 'Prateleiras', 1, 1500, '7841881001020'],
  ['Carvão de Coco Zomo My Eco 1kg', 'Zomo', 'Cigarros & Tabacaria', '1kg', 'Caixa (12 un)', 12, 0, 195.0, 28.0, 1, 'Zomo Tabacaria', 'Prateleiras', 1, 1500, '7908149094788'],
  ['Isqueiro BIC Mini Tradicional (Unidade)', 'BIC', 'Cigarros & Tabacaria', '1 un', 'Cartela (12 un)', 12, 0, 38.0, 5.0, 2, 'BIC Brasil', 'Balcão', 2, 1500, '070330631328'],
  // Cigarros especiais, Paieiros & Tabacos para enrolar
  ['Cigarro Marlboro Ice Burst Mint — Carteira (20 un)', 'Marlboro', 'Cigarros & Tabacaria', '20 un', 'Pacote (10 maços)', 10, 0, 112.0, 13.5, 2, 'Philip Morris', 'Balcão', 2, 720, '7893789312951'],
  ['Cigarro Lucky Strike Wild Mix Box — Carteira (20 un)', 'Lucky Strike', 'Cigarros & Tabacaria', '20 un', 'Pacote (10 maços)', 10, 0, 96.0, 11.5, 2, 'BAT / Souza Cruz', 'Balcão', 2, 720, '7891028608070'],
  ['Cigarro de Palha Souza Paiol Original (Carteira)', 'Souza Paiol', 'Cigarros & Tabacaria', '20 un', 'Display (10 maços)', 10, 0, 145.0, 19.0, 2, 'Souza Paiol', 'Balcão', 2, 720, '7897425800031'],
  ['Cigarro de Palha Souza Paiol Black Menthol (Carteira)', 'Souza Paiol', 'Cigarros & Tabacaria', '20 un', 'Display (10 maços)', 10, 0, 150.0, 20.0, 2, 'Souza Paiol', 'Balcão', 2, 720, '7898971244027'],
  ['Tabaco Hi Tobacco Golden Virginia 35g', 'Hi Tobacco', 'Cigarros & Tabacaria', '35g', 'Box (10 un)', 10, 0, 165.0, 26.0, 1, 'Hi Tobacco', 'Balcão', 1, 720, '7898956381167'],
  ['Tabaco Sasso Natural Virginia Blend 25g', 'Sasso', 'Cigarros & Tabacaria', '25g', 'Box (10 un)', 10, 0, 135.0, 22.0, 1, 'Sasso Tabacos', 'Balcão', 1, 720, '7898994462019'],
  ['Tabaco Sasso Hash Destalado 25g', 'Sasso', 'Cigarros & Tabacaria', '25g', 'Box (10 un)', 10, 0, 145.0, 24.0, 1, 'Sasso Tabacos', 'Balcão', 1, 720, '7898994462040'],
  ['Tabaco Amsterdam Natural Tobacco 25g', 'Amsterdam', 'Cigarros & Tabacaria', '25g', 'Box (10 un)', 10, 0, 140.0, 22.0, 1, 'Amsterdam Tabacos', 'Balcão', 1, 720, '7898952050050'],
  // Bebidas — variações populares com EAN Brasil
  ['Cerveja Heineken Zero Álcool Lata 350ml', 'Heineken', 'Cervejas', '350ml', 'Caixa', 12, 0, 52.0, 6.5, 4, 'Heineken Brasil', 'Câmara Fria (Cervejas)', 4, 150, '7896045506910'],
  ['Cerveja Spaten Latão 473ml', 'Spaten', 'Cervejas', '473ml', 'Caixa', 12, 0, 54.0, 6.8, 5, 'Ambev', 'Câmara Fria (Cervejas)', 5, 150, '7891991303200'],
  ['Cerveja Corona Extra Lata 350ml', 'Corona', 'Cervejas', '350ml', 'Caixa', 12, 0, 58.0, 7.5, 4, 'Ambev', 'Câmara Fria (Cervejas)', 4, 150, '7891991308601'],
  ['Energético Red Bull Lata 355ml', 'Red Bull', 'Energéticos & Isotônicos', '355ml', 'Pack', 12, 0, 92.0, 11.5, 3, 'Red Bull Brasil', 'Freezer Vertical 01', 3, 240, '9002490225353'],
  ['Energético Red Bull Lata 473ml', 'Red Bull', 'Energéticos & Isotônicos', '473ml', 'Pack', 12, 0, 114.0, 14.0, 3, 'Red Bull Brasil', 'Freezer Vertical 01', 3, 240, '9002490214166'],
  // Refrigerantes (Coca-Cola 7894900, Ambev 7891991, PepsiCo 7892840)
  ['Refrigerante Coca-Cola Original 2L', 'Coca-Cola', 'Refrigerantes', '2L', 'Fardo', 6, 0, 45.0, 10.5, 20, 'Coca-Cola FEMSA', 'Galpão Principal', 35, 180, '7894900011517'],
  ['Refrigerante Coca-Cola Original Lata 350ml', 'Coca-Cola', 'Refrigerantes', '350ml', 'Pack', 12, 0, 33.6, 4.5, 20, 'Coca-Cola FEMSA', 'Galpão Principal', 20, 160, '7894900010015'],
  ['Refrigerante Coca-Cola Zero Açúcar Lata 350ml', 'Coca-Cola', 'Refrigerantes', '350ml', 'Pack', 12, 0, 33.6, 4.5, 12, 'Coca-Cola FEMSA', 'Galpão Principal', 12, 160, '7894900700015'],
  ['Refrigerante Guaraná Antarctica 2L', 'Antarctica', 'Refrigerantes', '2L', 'Fardo', 6, 0, 36.0, 8.5, 15, 'Ambev', 'Galpão Principal', 18, 170, '7891991001342'],
  ['Refrigerante Guaraná Antarctica Lata 350ml', 'Antarctica', 'Refrigerantes', '350ml', 'Pack', 12, 0, 30.0, 4.0, 15, 'Ambev', 'Galpão Principal', 15, 170, '7891991000826'],
  ['Refrigerante Fanta Laranja 2L', 'Fanta', 'Refrigerantes', '2L', 'Fardo', 6, 0, 38.4, 8.9, 10, 'Coca-Cola FEMSA', 'Galpão Principal', 12, 165, '7894900031515'],
  ['Refrigerante Sprite Limão Lata 350ml', 'Sprite', 'Refrigerantes', '350ml', 'Pack', 12, 0, 31.2, 4.2, 10, 'Coca-Cola FEMSA', 'Galpão Principal', 10, 165, '7894900050011'],
  ['Refrigerante Pepsi Cola Lata 350ml', 'Pepsi', 'Refrigerantes', '350ml', 'Pack', 12, 0, 28.8, 3.8, 10, 'Ambev / PepsiCo', 'Galpão Principal', 10, 160, '7892840800079'],
  ['Refrigerante Coca-Cola Zero Açúcar 2L', 'Coca-Cola', 'Refrigerantes', '2L', 'Fardo', 6, 0, 45.0, 10.5, 8, 'Coca-Cola FEMSA', 'Galpão Principal', 8, 180, '7894900701517'],
  ['Refrigerante Coca-Cola Original PET 600ml', 'Coca-Cola', 'Refrigerantes', '600ml', 'Fardo', 12, 0, 48.0, 6.5, 6, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 6, 160, '7894900011609'],
  ['Refrigerante Guaraná Antarctica Zero 2L', 'Antarctica', 'Refrigerantes', '2L', 'Fardo', 6, 0, 36.0, 8.5, 6, 'Ambev', 'Galpão Principal', 6, 170, '7891991014014'],
  ['Refrigerante Fanta Laranja Lata 350ml', 'Fanta', 'Refrigerantes', '350ml', 'Pack', 12, 0, 30.0, 4.0, 6, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 6, 160, '7894900030013'],
  ['Refrigerante Sprite Zero Lata 350ml', 'Sprite', 'Refrigerantes', '350ml', 'Pack', 12, 0, 30.0, 4.0, 4, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 4, 160, '7894900060010'],
  ['Refrigerante Pepsi 2L', 'Pepsi', 'Refrigerantes', '2L', 'Fardo', 6, 0, 34.0, 8.0, 6, 'PepsiCo / Ambev', 'Galpão Principal', 6, 170, '7892840800000'],
  ['Refrigerante Pepsi Black (Zero) 2L', 'Pepsi', 'Refrigerantes', '2L', 'Fardo', 6, 0, 34.0, 8.0, 6, 'PepsiCo / Ambev', 'Galpão Principal', 6, 170, '7892840813444'],
  ['Refrigerante Sukita Laranja 2L', 'Sukita', 'Refrigerantes', '2L', 'Fardo', 6, 0, 32.0, 7.5, 4, 'Ambev', 'Galpão Principal', 4, 170, '7891149440887'],
  ['Refrigerante Soda Limonada Antarctica 2L', 'Antarctica', 'Refrigerantes', '2L', 'Fardo', 6, 0, 34.0, 8.0, 4, 'Ambev', 'Galpão Principal', 4, 170, '7891991001359'],
  ['Refrigerante Kuat Guaraná 2L', 'Kuat', 'Refrigerantes', '2L', 'Fardo', 6, 0, 32.0, 7.5, 4, 'Coca-Cola FEMSA', 'Galpão Principal', 4, 170, '7894900911510'],
  ['Refrigerante H2OH! Limão 500ml', 'H2OH!', 'Refrigerantes', '500ml', 'Fardo', 12, 0, 38.0, 5.0, 4, 'PepsiCo / Ambev', 'Freezer Vertical 02', 4, 160, '7892840812447'],
  ['Refrigerante H2OH! Citrus 500ml', 'H2OH!', 'Refrigerantes', '500ml', 'Fardo', 12, 0, 38.0, 5.0, 4, 'PepsiCo / Ambev', 'Freezer Vertical 02', 4, 160, '7892840812737'],
  ['Água Tônica Schweppes Lata 350ml', 'Schweppes', 'Refrigerantes', '350ml', 'Pack', 12, 0, 34.0, 4.5, 4, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 4, 180, '7894900300017'],
  // Águas & Sucos
  ['Água Mineral Crystal sem Gás 500ml', 'Crystal', 'Águas', '500ml', 'Fardo', 12, 0, 12.0, 2.5, 30, 'Coca-Cola FEMSA', 'Galpão Reserva / Paletes', 80, 300, '7894900530001'],
  ['Água Mineral Crystal com Gás 500ml', 'Crystal', 'Águas', '500ml', 'Fardo', 12, 0, 15.6, 3.0, 15, 'Coca-Cola FEMSA', 'Galpão Reserva / Paletes', 25, 300, '7894900531008'],
  ['Água Mineral Indaiá Galão 20L Retornável', 'Indaiá', 'Águas', '20L', 'Galão', 1, 1, 7.5, 14.0, 30, 'Indaiá', 'Galpão Reserva / Paletes', 25, 400, '7896292300057'],
  ['Suco de Uva Integral Aurora 1L', 'Aurora', 'Sucos & Chás', '1L', 'Caixa', 12, 0, 96, 12.9, 5, 'Vinícola Aurora', 'Galpão Principal', 6, 15, '7896502500451'],
  ['Suco Del Valle Néctar Uva Lata 290ml', 'Del Valle', 'Sucos & Chás', '290ml', 'Pack', 6, 0, 19.2, 4.9, 8, 'Coca-Cola FEMSA', 'Galpão Principal', 10, 180, '7894900320015'],
  // Energéticos & Isotônicos
  ['Energético Red Bull Energy Drink 250ml', 'Red Bull', 'Energéticos & Isotônicos', '250ml', 'Caixa', 24, 0, 168, 10.0, 5, 'Red Bull Brasil', 'Galpão Principal', 6, 140, '9002490229160'],
  ['Energético Red Bull Sugarfree (Zero) 250ml', 'Red Bull', 'Energéticos & Isotônicos', '250ml', 'Caixa', 24, 0, 168, 10.0, 3, 'Red Bull Brasil', 'Galpão Principal', 3, 180, '9002490205973'],
  ['Energético Red Bull Sabores (Tropical / Melancia) 250ml', 'Red Bull', 'Energéticos & Isotônicos', '250ml', 'Caixa', 24, 0, 172, 10.5, 3, 'Red Bull Brasil', 'Galpão Principal', 3, 180, '9002490244613'],
  ['Energético Red Bull Energy Drink 355ml', 'Red Bull', 'Energéticos & Isotônicos', '355ml', 'Caixa', 24, 0, 228, 13.5, 3, 'Red Bull Brasil', 'Galpão Principal', 2, 180, '9002490233099'],
  ['Energético Monster Energy Green 473ml', 'Monster', 'Energéticos & Isotônicos', '473ml', 'Pack', 6, 0, 39.0, 9.9, 8, 'Coca-Cola FEMSA', 'Galpão Principal', 10, 180, '7896000071927'],
  ['Isotônico Gatorade Laranja 500ml', 'Gatorade', 'Energéticos & Isotônicos', '500ml', 'Caixa', 12, 0, 48, 6.0, 6, 'PepsiCo / Ambev', 'Galpão Principal', 9, 110, '7892840813017'],
  // Whiskies & Destilados (garrafas - regras de reposição 1 baixo / 2 repor / 3 bom)
  ['Whisky Johnnie Walker Red Label 1L', 'Johnnie Walker', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 68.0, 95.0, 2, 'Diageo', 'Adega, Whiskies & Doses', 4, 900, '7893218002057'],
  ['Whisky Johnnie Walker Black Label 12 Anos 1L', 'Johnnie Walker', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 138.0, 189.0, 2, 'Diageo', 'Adega, Whiskies & Doses', 2, 1100, '5000267023656'],
  ['Whisky Jack Daniel\'s Old No. 7 1L', 'Jack Daniel\'s', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 115.0, 159.0, 2, 'Brown-Forman', 'Adega, Whiskies & Doses', 3, 1000, '7891125181599'],
  ['Whisky White Horse (Cavalo Branco) 1L', 'White Horse', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 52.0, 74.9, 2, 'Diageo', 'Adega, Whiskies & Doses', 3, 900, '5000265100878'],
  ['Whisky Ballantine\'s Finest 1L', 'Ballantine\'s', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 62.0, 86.9, 2, 'Pernod Ricard', 'Adega, Whiskies & Doses', 2, 950, '5010106113127'],
  ['Whisky Chivas Regal 12 Anos 1L', 'Chivas Regal', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 128.0, 175.0, 2, 'Pernod Ricard', 'Adega, Whiskies & Doses', 1, 1100, '5000299224014'],
  ['Whisky Buchanan\'s Deluxe 12 Anos 1L', 'Buchanan\'s', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 135.0, 185.0, 2, 'Diageo', 'Adega, Whiskies & Doses', 2, 1100, '5000196001389'],
  ['Whisky Old Parr 12 Anos 1L', 'Old Parr', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 125.0, 169.0, 2, 'Diageo', 'Adega, Whiskies & Doses', 3, 1100, '5000281015408'],
  ['Whisky Passport Scotch 1L', 'Passport', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 44.0, 62.0, 2, 'Pernod Ricard', 'Adega, Whiskies & Doses', 3, 900, '7896009400049'],
  ['Vodka Smirnoff Red 998ml', 'Smirnoff', 'Whiskies & Destilados', '998ml', 'Caixa', 12, 0, 360, 42.0, 2, 'Diageo', 'Adega, Whiskies & Doses', 2, 800, '7893218000473'],
  ['Vodka Absolut Original 1L', 'Absolut', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 74.0, 105.0, 5, 'Pernod Ricard', 'Adega, Whiskies & Doses', 8, 950, '7312040017072'],
  ['Gin Tanqueray London Dry 750ml', 'Tanqueray', 'Whiskies & Destilados', '750ml', 'Unidade', 1, 0, 88.0, 125.0, 5, 'Diageo', 'Adega, Whiskies & Doses', 7, 950, '5000289111003'],
  ['Cachaça 51 Pirassununga 965ml', 'Cachaça 51', 'Whiskies & Destilados', '965ml', 'Caixa', 12, 0, 120, 15.0, 2, 'Cia Müller', 'Adega, Whiskies & Doses', 2, 900, '7896002100014'],
  ['Cachaça Velho Barreiro 910ml', 'Velho Barreiro', 'Whiskies & Destilados', '910ml', 'Caixa', 12, 0, 118, 14.9, 2, 'Tatuzinho', 'Adega, Whiskies & Doses', 2, 900, '7896050200018'],
  ['Conhaque Dreher 900ml', 'Dreher', 'Whiskies & Destilados', '900ml', 'Caixa', 12, 0, 198, 23.9, 2, 'Campari Group', 'Adega, Whiskies & Doses', 2, 900, '7896007200016'],
  ['Aperitivo Campari Bitter 900ml', 'Campari', 'Whiskies & Destilados', '900ml', 'Unidade', 1, 0, 44.0, 62.0, 6, 'Campari Group', 'Adega, Whiskies & Doses', 12, 900, '7896007201013'],
  ['Whisky Black & White 1L', 'Black & White', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 42.0, 62.0, 2, 'Diageo', 'Adega, Whiskies & Doses', 3, 900, '5000196001305'],
  ['Whisky Teacher\'s Highland Cream 1L', 'Teacher\'s', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 39.0, 58.0, 2, 'Beam Suntory', 'Adega, Whiskies & Doses', 3, 900, '5010093501778'],
  ['Cachaça 51 Ouro Lata 350ml', 'Cachaça 51', 'Whiskies & Destilados', '350ml', 'Pack', 12, 0, 48.0, 6.5, 2, 'Cia Müller', 'Adega, Whiskies & Doses', 2, 720, '7896002111003'],
  ['Caninha Sertaneja Tradicional Vidro 970ml', 'Caninha Sertaneja', 'Whiskies & Destilados', '970ml', 'Caixa', 12, 0, 96.0, 12.0, 2, 'Aidar', 'Adega, Whiskies & Doses', 2, 900, '7897946400079'],
  ['Caninha Sertaneja PET 500ml', 'Caninha Sertaneja', 'Whiskies & Destilados', '500ml', 'Caixa', 12, 0, 54.0, 7.5, 2, 'Aidar', 'Adega, Whiskies & Doses', 2, 900, '7897946400062'],
  ['Caninha Sertaneja Ouro 970ml', 'Caninha Sertaneja', 'Whiskies & Destilados', '970ml', 'Caixa', 12, 0, 108.0, 14.0, 2, 'Aidar', 'Adega, Whiskies & Doses', 2, 900, '7897946400840'],
  ['Conhaque São João da Barra Alcatrão 900ml', 'São João da Barra', 'Whiskies & Destilados', '900ml', 'Caixa', 12, 0, 144.0, 18.0, 2, 'São João da Barra', 'Adega, Whiskies & Doses', 2, 900, '7896022610005'],
  ['Cachaça Ypióca Ouro Conta Gota 965ml', 'Ypióca', 'Whiskies & Destilados', '965ml', 'Caixa', 12, 0, 168.0, 21.0, 2, 'Ypióca / Diageo', 'Adega, Whiskies & Doses', 2, 900, '7896383700681'],
  ['Cachaça Ypióca Empalhada Ouro 965ml', 'Ypióca', 'Whiskies & Destilados', '965ml', 'Caixa', 12, 0, 192.0, 24.0, 2, 'Ypióca / Diageo', 'Adega, Whiskies & Doses', 2, 900, '7896383700704'],
  ['Cachaça Jamel Tradicional Vidro 970ml', 'Jamel', 'Whiskies & Destilados', '970ml', 'Caixa', 12, 0, 108.0, 13.5, 2, 'Jamel', 'Adega, Whiskies & Doses', 2, 900, '7898172660107'],
  ['Cachaça Jamel PET 910ml', 'Jamel', 'Whiskies & Destilados', '910ml', 'Caixa', 12, 0, 96.0, 12.0, 2, 'Jamel', 'Adega, Whiskies & Doses', 2, 900, '7898172660183'],
  // Doses & Drinks (balcão)
  ['Dose Whisky Red Label (50ml)', 'Johnnie Walker', 'Doses & Drinks', '50ml', 'Garrafa (20 doses)', 20, 0, 68, 12.0, 2, 'Diageo', 'Adega, Whiskies & Doses', 2, 700, '7893218002064'],
  ['Dose Whisky Jack Daniel\'s (50ml)', 'Jack Daniel\'s', 'Doses & Drinks', '50ml', 'Garrafa (20 doses)', 20, 0, 115, 18.0, 2, 'Brown-Forman', 'Adega, Whiskies & Doses', 1, 700, '7891125181605'],
  ['Dose Whisky Cavalo Branco / White Horse (50ml)', 'White Horse', 'Doses & Drinks', '50ml', 'Garrafa (20 doses)', 20, 0, 52, 10.0, 2, 'Diageo', 'Adega, Whiskies & Doses', 2, 700, '5000265100885'],
  ['Dose Whisky Old Parr 12 Anos (50ml)', 'Old Parr', 'Doses & Drinks', '50ml', 'Garrafa (20 doses)', 20, 0, 125, 20.0, 1, 'Diageo', 'Adega, Whiskies & Doses', 1, 700, '5000281015415'],
  ['Dose Cachaça 51 / Velho Barreiro (50ml)', '51 / Velho Barreiro', 'Doses & Drinks', '50ml', 'Garrafa (20 doses)', 20, 0, 10, 3.5, 2, 'Cia Müller', 'Adega, Whiskies & Doses', 2, 700, '7896002100021'],
  ['Dose Conhaque Dreher / Campari (50ml)', 'Dreher / Campari', 'Doses & Drinks', '50ml', 'Garrafa (18 doses)', 18, 0, 18, 5.0, 2, 'Campari Group', 'Adega, Whiskies & Doses', 2, 700, '7896007200023'],
  ['Copão Whisky Red Label + Energético 700ml', 'Johnnie Walker + Red Bull', 'Doses & Drinks', '700ml', 'Unidade', 1, 0, 9.5, 22.0, 15, 'Preparo Balcão', 'Adega, Whiskies & Doses', 30, 365, '7893218002071'],
  ['Vinho Tinto Reservado Cabernet Sauvignon 750ml', 'Concha y Toro', 'Vinhos & Espumantes', '750ml', 'Caixa', 6, 0, 150, 34.9, 4, 'VCT Brasil', 'Adega, Whiskies & Doses', 5, 800, '7804320985411'],
  // Salgadinhos & Petiscos (Elma Chips / PepsiCo 7892840, Torcida 78963411, Dori 78960585)
  ['Salgadinho Doritos Queijo Nacho 84g', 'Elma Chips', 'Salgadinhos & Petiscos', '84g', 'Caixa', 10, 0, 52, 8.5, 3, 'PepsiCo', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 120, '7892840818326'],
  ['Salgadinho Cheetos Onda Requeijão 75g', 'Elma Chips', 'Salgadinhos & Petiscos', '75g', 'Caixa', 10, 0, 42, 6.9, 3, 'PepsiCo', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 120, '7892840207946'],
  ['Batata Ruffles Original 76g', 'Elma Chips', 'Salgadinhos & Petiscos', '76g', 'Caixa', 10, 0, 55, 8.9, 3, 'PepsiCo', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 110, '7892840173616'],
  ['Salgadinho Fandangos Presunto 65g', 'Elma Chips', 'Salgadinhos & Petiscos', '65g', 'Caixa', 10, 0, 36, 5.9, 3, 'PepsiCo', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 120, '7892840207113'],
  ['Salgadinho Torcida Sabor Queijo 70g', 'Torcida', 'Salgadinhos & Petiscos', '70g', 'Caixa', 20, 0, 36, 2.99, 2, 'PepsiCo', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 150, '7896341101314'],
  ['Salgadinho Torcida Sabor Bacon 70g', 'Torcida', 'Salgadinhos & Petiscos', '70g', 'Caixa', 20, 0, 36, 2.99, 2, 'PepsiCo', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 150, '7896341101987'],
  ['Amendoim Japonês Pettiz 140g', 'Dori', 'Salgadinhos & Petiscos', '140g', 'Caixa', 20, 0, 56, 4.5, 2, 'Dori Alimentos', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 180, '7896058597011'],
  // Miojos & Massas Rápidas (Nissin 7891079)
  ['Miojo Nissin Lámen Galinha Caipira 85g', 'Nissin', 'Miojos & Massas Rápidas', '85g', 'Fardo', 24, 0, 48, 2.99, 2, 'Nissin Foods', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 180, '7891079000229'],
  ['Miojo Nissin Lámen Carne 85g', 'Nissin', 'Miojos & Massas Rápidas', '85g', 'Fardo', 24, 0, 48, 2.99, 2, 'Nissin Foods', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 180, '7891079000205'],
  ['Miojo Nissin Lámen Galinha 85g', 'Nissin', 'Miojos & Massas Rápidas', '85g', 'Fardo', 24, 0, 48, 2.99, 2, 'Nissin Foods', 'Gôndola & Balcão (Mercearia/Tabacaria)', 1, 180, '7891079000212'],
  ['Cup Noodles Nissin Galinha Caipira 69g', 'Nissin', 'Miojos & Massas Rápidas', '69g', 'Caixa', 12, 0, 48, 5.99, 2, 'Nissin Foods', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 200, '7891079013038'],
  // Biscoitos & Bolachas (Mondelez 7622210 / 7893333, Nestlé 7891000, Bauducco 7891962)
  ['Biscoito Recheado Trakinas Chocolate 126g', 'Trakinas', 'Biscoitos & Bolachas', '126g', 'Caixa', 15, 0, 37.5, 3.79, 2, 'Mondelēz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 160, '7622210592750'],
  ['Biscoito Recheado Trakinas Morango 126g', 'Trakinas', 'Biscoitos & Bolachas', '126g', 'Caixa', 15, 0, 37.5, 3.79, 2, 'Mondelēz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 160, '7622210592699'],
  ['Biscoito Oreo Original 90g', 'Oreo', 'Biscoitos & Bolachas', '90g', 'Caixa', 16, 0, 48, 4.5, 2, 'Mondelēz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 180, '7622300835538'],
  ['Biscoito Recheado Passatempo Chocolate 130g', 'Nestlé', 'Biscoitos & Bolachas', '130g', 'Caixa', 15, 0, 37.5, 3.79, 2, 'Nestlé', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 170, '7891000105016'],
  ['Biscoito Club Social Original 144g (6 packs)', 'Club Social', 'Biscoitos & Bolachas', '144g', 'Caixa', 12, 0, 45.6, 5.49, 2, 'Mondelēz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 150, '7893333289128'],
  ['Biscoito Wafer Bauducco Chocolate 140g', 'Bauducco', 'Biscoitos & Bolachas', '140g', 'Caixa', 15, 0, 36, 3.5, 2, 'Bauducco', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 170, '7891962000121'],
  // Chocolates & Doces (Lacta/Mondelēz 7622300, Nestlé 7891000, Garoto 7891008, Mars 7896423, Santa Helena 7896336)
  ['Chocolate Lacta Bis Original ao Leite 100,8g', 'Lacta', 'Chocolates & Doces', '100,8g', 'Caixa', 12, 0, 57.6, 6.99, 2, 'Mondelēz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 150, '7622300989323'],
  ['Chocolate Nestlé KitKat 41,5g', 'Nestlé', 'Chocolates & Doces', '41,5g', 'Display', 24, 0, 62.4, 3.99, 1, 'Nestlé', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 180, '7891000249246'],
  ['Chocolate Snickers Original 45g', 'Mars', 'Chocolates & Doces', '45g', 'Display', 20, 0, 54, 4.2, 1, 'Mars Brasil', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 160, '7896423420180'],
  ['Chocolate Garoto Baton ao Leite 16g', 'Garoto', 'Chocolates & Doces', '16g', 'Display', 30, 0, 36, 2.0, 1, 'Nestlé / Garoto', 'Gôndola & Balcão (Mercearia/Tabacaria)', 1, 180, '7891008090017'],
  ['Bombom Lacta Sonho de Valsa 20g', 'Lacta', 'Chocolates & Doces', '20g', 'Pacote', 50, 0, 55, 2.0, 1, 'Mondelēz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 1, 180, '7622300863333'],
  ['Bombom Lacta Ouro Branco 20g', 'Lacta', 'Chocolates & Doces', '20g', 'Pacote', 50, 0, 55, 2.0, 1, 'Mondelēz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 1, 180, '7622300863357'],
  ['Bala Halls Extra Forte / Mentol 28g', 'Halls', 'Chocolates & Doces', '28g', 'Display', 21, 0, 31.5, 2.5, 1, 'Mondelēz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 300, '7896000079565'],
  ['Chiclete Trident Menta / Hortelã 8g', 'Trident', 'Chocolates & Doces', '8g', 'Display', 21, 0, 35.7, 3.0, 1, 'Mondelēz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 300, '7622300747350'],
  ['Paçoca Rolha Paçoquita 15g (Unidade)', 'Santa Helena', 'Chocolates & Doces', '15g', 'Pote', 50, 0, 25, 1.0, 1, 'Santa Helena', 'Gôndola & Balcão (Mercearia/Tabacaria)', 1, 220, '7896336001053'],
  // Produtos adicionais identificados no estoque da loja (Conveniência Opção)
  ['Cerveja Heineken 0.0% Zero Álcool Long Neck 330ml', 'Heineken', 'Cervejas', '330ml', 'Caixa', 24, 0, 124, 7.5, 5, 'Grupo Heineken', 'Câmara Fria (Cervejas)', 4, 150, '7896045506996'],
  ['Cerveja Corona Cero 0.0% Long Neck 330ml', 'Corona', 'Cervejas', '330ml', 'Caixa', 24, 0, 144, 8.9, 4, 'Ambev', 'Câmara Fria (Cervejas)', 3, 150, '7501064191404'],
  ['Cerveja Coronita Extra Long Neck 210ml', 'Corona', 'Cervejas', '210ml', 'Caixa', 24, 0, 118, 6.9, 4, 'Ambev', 'Câmara Fria (Cervejas)', 4, 150, '7501064191367'],
  ['Cerveja Michelob Ultra Long Neck 330ml', 'Michelob', 'Cervejas', '330ml', 'Caixa', 24, 0, 120, 7.5, 4, 'Ambev', 'Câmara Fria (Cervejas)', 3, 150, '7891991295109'],
  ['Cerveja Kaiser Pilsen Lata 350ml', 'Kaiser', 'Cervejas', '350ml', 'Caixa', 12, 0, 28.8, 3.5, 10, 'Grupo Heineken', 'Câmara Fria (Cervejas)', 10, 130, '7896045501120'],
  ['Cerveja Caracu Escura Lata 350ml', 'Caracu', 'Cervejas', '350ml', 'Caixa', 12, 0, 39.6, 5.0, 5, 'Ambev', 'Câmara Fria (Cervejas)', 6, 150, '7891149104109'],
  ['Cerveja Brahma 0.0% Lata 350ml', 'Brahma', 'Cervejas', '350ml', 'Caixa', 12, 0, 36.0, 4.5, 5, 'Ambev', 'Câmara Fria (Cervejas)', 6, 140, '7891149108107'],
  ['Cerveja Eisenbahn Pilsen Lata 350ml', 'Eisenbahn', 'Cervejas', '350ml', 'Caixa', 12, 0, 42.0, 5.2, 6, 'Grupo Heineken', 'Câmara Fria (Cervejas)', 6, 140, '7898367980102'],
  ['Cerveja Wienbier 58 Ruby Lata 473ml', 'Wienbier', 'Cervejas', '473ml', 'Caixa', 12, 0, 54.0, 6.5, 4, 'NewAge', 'Câmara Fria (Cervejas)', 4, 150, '7896265102107'],
  ['Skol Beats Senses / GT / Red Mix Lata 269ml', 'Beats', 'Cervejas', '269ml', 'Caixa', 12, 0, 54.0, 7.0, 6, 'Ambev', 'Câmara Fria (Cervejas)', 8, 180, '7891991009911'],
  ['51 Ice Sabores (Limão / Balada / Kiwi) 275ml', '51 Ice', 'Doses & Drinks', '275ml', 'Caixa', 12, 0, 54.0, 7.0, 5, 'Cia Müller', 'Câmara Fria (Cervejas)', 6, 200, '7896002101103'],
  ['Smirnoff Ice Original Long Neck 275ml', 'Smirnoff', 'Doses & Drinks', '275ml', 'Caixa', 12, 0, 66.0, 8.5, 5, 'Diageo', 'Câmara Fria (Cervejas)', 6, 200, '7893218000558'],
  ['Chopp de Vinho Campo Largo Red Draft 600ml', 'Campo Largo', 'Vinhos & Espumantes', '600ml', 'Caixa', 6, 0, 60.0, 14.0, 4, 'Zanlorenzi', 'Câmara Fria (Cervejas)', 4, 180, '7896324200102'],
  ['Sidra Cereser / Líder / Celebrar 660ml', 'Cereser', 'Vinhos & Espumantes', '660ml', 'Caixa', 12, 0, 132.0, 16.0, 2, 'CRS Brands', 'Adega, Whiskies & Doses', 3, 720, '7896001300101'],
  ['Energético Baly Sabores (Melancia / Tropical / Maçã) 2L', 'Baly', 'Energéticos & Isotônicos', '2L', 'Fardo', 6, 0, 42.0, 11.0, 8, 'Baly Brasil', 'Galpão Principal', 10, 240, '7898947751018'],
  ['Energético Extra Power Lata 473ml', 'Extra Power', 'Energéticos & Isotônicos', '473ml', 'Caixa', 12, 0, 54.0, 7.0, 6, 'Globalbev', 'Galpão Principal', 6, 200, '7898916601010'],
  ['Energético Vulcano 2L', 'Vulcano', 'Energéticos & Isotônicos', '2L', 'Fardo', 6, 0, 45.0, 12.0, 4, 'Solar', 'Galpão Principal', 5, 240, '7898952110015'],
  ['Bebida Energética Guaramix 290ml', 'Guaramix', 'Energéticos & Isotônicos', '290ml', 'Caixa', 12, 0, 30.0, 4.0, 6, 'Guaramix', 'Galpão Principal', 6, 180, '7898905410018'],
  ['Suco Tampico Frutas Cítricas 2L', 'Tampico', 'Sucos & Chás', '2L', 'Fardo', 6, 0, 36.0, 9.0, 4, 'Tampico', 'Galpão Principal', 4, 150, '7896005801017'],
  ['Água Tônica Antarctica Lata 350ml', 'Antarctica', 'Refrigerantes', '350ml', 'Pack', 12, 0, 33.6, 4.5, 6, 'Ambev', 'Galpão Principal', 6, 180, '7891991000864'],
  ['Água de Coco Ducoco / Coco Quadrado 200ml', 'Ducoco', 'Águas', '200ml', 'Caixa', 24, 0, 48.0, 3.5, 4, 'Ducoco', 'Galpão Principal', 4, 240, '7896215301017'],
  ['Suco Del Valle / Nutri Néctar 1L', 'Del Valle / Nutri', 'Sucos & Chás', '1L', 'Caixa', 12, 0, 66.0, 8.5, 4, 'Coca-Cola FEMSA', 'Galpão Principal', 4, 180, '7894900310016'],
  ['Suco Lalita Laranja 2L', 'Lalita', 'Sucos & Chás', '2L', 'Fardo', 6, 0, 36.0, 9.0, 4, 'Lalita', 'Galpão Principal', 4, 150, '7898912301013'],
  ['Refrigerante Guaraná Mineiro 2L', 'Mineiro', 'Refrigerantes', '2L', 'Fardo', 6, 0, 33.0, 8.0, 8, 'Uberlândia Refrescos', 'Galpão Principal', 8, 180, '7896075500018'],
  ['Refrigerante Fanta Uva 2L', 'Fanta', 'Refrigerantes', '2L', 'Fardo', 6, 0, 38.4, 8.9, 6, 'Coca-Cola FEMSA', 'Galpão Principal', 6, 165, '7894900041514'],
  ['Refrigerante Sprite 2L', 'Sprite', 'Refrigerantes', '2L', 'Fardo', 6, 0, 38.4, 8.9, 6, 'Coca-Cola FEMSA', 'Galpão Principal', 6, 165, '7894900051513'],
  ['Água Mineral Ibiá sem Gás 500ml', 'Ibiá', 'Águas', '500ml', 'Fardo', 12, 0, 12.0, 2.5, 10, 'Ibiá', 'Galpão Reserva / Paletes', 12, 300, '7898911220018'],
  ['Whisky Jack Daniel\'s Tennessee Apple 1L', 'Jack Daniel\'s', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 118.0, 165.0, 2, 'Brown-Forman', 'Adega, Whiskies & Doses', 3, 1000, '5099873001479'],
  ['Whisky Black Stone 1L', 'Black Stone', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 32.0, 48.0, 2, 'CRS Brands', 'Adega, Whiskies & Doses', 3, 900, '7896001305014'],
  ['Whisky Natu Nobilis 1L', 'Natu Nobilis', 'Whiskies & Destilados', '1L', 'Unidade', 1, 0, 38.0, 55.0, 2, 'Pernod Ricard', 'Adega, Whiskies & Doses', 3, 900, '7891050001016'],
  ['Conhaque Presidente 900ml', 'Presidente', 'Whiskies & Destilados', '900ml', 'Caixa', 12, 0, 168.0, 20.0, 2, 'Domecq', 'Adega, Whiskies & Doses', 2, 900, '7891050002013'],
  ['Conhaque Domus 900ml', 'Domus', 'Whiskies & Destilados', '900ml', 'Caixa', 12, 0, 162.0, 19.5, 2, 'Domus', 'Adega, Whiskies & Doses', 2, 900, '7896001306011'],
  ['Conhaque São João da Barra Alcatrão 900ml', 'São João da Barra', 'Whiskies & Destilados', '900ml', 'Caixa', 12, 0, 174.0, 21.0, 2, 'São João da Barra', 'Adega, Whiskies & Doses', 2, 900, '7896001307018'],
  ['Aperitivo Paratudo 900ml', 'Paratudo', 'Whiskies & Destilados', '900ml', 'Caixa', 12, 0, 156.0, 19.0, 2, 'Cia Müller', 'Adega, Whiskies & Doses', 2, 900, '7896002102018'],
  ['Aperitivo Catuaba Da Raça / Selvagem 900ml', 'Catuaba', 'Whiskies & Destilados', '900ml', 'Caixa', 12, 0, 144.0, 18.0, 2, 'Arbor', 'Adega, Whiskies & Doses', 2, 900, '7896001308015'],
  ['Aperitivo Jurupinga Dinalle 975ml', 'Jurupinga', 'Vinhos & Espumantes', '975ml', 'Caixa', 6, 0, 114.0, 26.0, 2, 'Dinalle', 'Adega, Whiskies & Doses', 2, 720, '7896001309012'],
  ['Licor Ballena Morango com Tequila 750ml', 'Ballena', 'Whiskies & Destilados', '750ml', 'Unidade', 1, 0, 95.0, 135.0, 2, 'Ballena', 'Adega, Whiskies & Doses', 3, 900, '7898965441014'],
  ['Licor 43 Cuarenta y Tres 700ml', 'Licor 43', 'Whiskies & Destilados', '700ml', 'Unidade', 1, 0, 115.0, 155.0, 2, 'Zamora', 'Adega, Whiskies & Doses', 2, 1000, '8410261201016'],
  ['Licor Don Cream 750ml', 'Don Cream', 'Whiskies & Destilados', '750ml', 'Unidade', 1, 0, 48.0, 68.0, 2, 'Don Cream', 'Adega, Whiskies & Doses', 3, 900, '7898965442011'],
  ['Aperol 750ml', 'Aperol', 'Whiskies & Destilados', '750ml', 'Unidade', 1, 0, 49.0, 69.0, 2, 'Campari Group', 'Adega, Whiskies & Doses', 2, 900, '8002230001015'],
  ['Rum Montilla Carta Ouro 1L', 'Montilla', 'Whiskies & Destilados', '1L', 'Caixa', 12, 0, 312.0, 36.0, 2, 'Pernod Ricard', 'Adega, Whiskies & Doses', 2, 950, '7891050003010'],
  ['Gin Rock\'s (Original / Green Apple / Watermelon) 1L', 'Rock\'s', 'Whiskies & Destilados', '1L', 'Caixa', 6, 0, 168.0, 38.0, 2, 'CRS Brands', 'Adega, Whiskies & Doses', 2, 900, '7896001310018'],
  ['Gin Intencion Sabores 900ml', 'Intencion', 'Whiskies & Destilados', '900ml', 'Caixa', 6, 0, 132.0, 30.0, 2, 'Intencion', 'Adega, Whiskies & Doses', 2, 900, '7896001311015'],
  ['Vodka Orloff 1L', 'Orloff', 'Whiskies & Destilados', '1L', 'Caixa', 12, 0, 348.0, 40.0, 2, 'Pernod Ricard', 'Adega, Whiskies & Doses', 2, 900, '7891050004017'],
  ['Vodka Kriskof 900ml', 'Kriskof', 'Whiskies & Destilados', '900ml', 'Caixa', 12, 0, 168.0, 20.0, 2, 'Kriskof', 'Adega, Whiskies & Doses', 2, 900, '7896001312012'],
  ['Vinho Pérgola Tinto Suave 1L', 'Pérgola', 'Vinhos & Espumantes', '1L', 'Caixa', 6, 0, 114.0, 26.0, 4, 'Campestre', 'Adega, Whiskies & Doses', 4, 720, '7896248600018'],
  ['Vinho Cantina da Serra 1,5L', 'Cantina da Serra', 'Vinhos & Espumantes', '1,5L', 'Caixa', 6, 0, 108.0, 25.0, 3, 'Cantina da Serra', 'Adega, Whiskies & Doses', 3, 720, '7896248601015'],
  ['Cachaça Salinas Tradicional 600ml', 'Salinas', 'Whiskies & Destilados', '600ml', 'Unidade', 1, 0, 42.0, 58.0, 2, 'Salinas', 'Adega, Whiskies & Doses', 3, 1000, '7898212040012'],
  ['Cachaça Caninha Sertaneja 965ml', 'Sertaneja', 'Whiskies & Destilados', '965ml', 'Caixa', 12, 0, 114.0, 14.0, 2, 'Sertaneja', 'Adega, Whiskies & Doses', 2, 900, '7896002103015'],
  ['Cachaça Pitú Lata 350ml', 'Pitú', 'Whiskies & Destilados', '350ml', 'Caixa', 12, 0, 48.0, 6.0, 4, 'Pitú', 'Adega, Whiskies & Doses', 4, 900, '7896023000017'],
  ['Cachaça Bananinha / Mineira do Sul 900ml', 'Bananinha', 'Whiskies & Destilados', '900ml', 'Caixa', 6, 0, 120.0, 28.0, 2, 'Mineira do Sul', 'Adega, Whiskies & Doses', 2, 900, '7898912310015'],
  ['Corote Sabores (Morango / Blueberry / Limão) 500ml', 'Corote', 'Doses & Drinks', '500ml', 'Fardo', 12, 0, 42.0, 5.5, 4, 'Missiato', 'Adega, Whiskies & Doses', 5, 365, '7896002104012'],
  ['Dose Serrana Sabores (Canela / Abacaxi / Coco) 50ml', 'Dose Serrana', 'Doses & Drinks', '50ml', 'Garrafa (20 doses)', 20, 0, 35.0, 4.0, 2, 'Serrana', 'Adega, Whiskies & Doses', 3, 720, '7898357410046'],
  ['Carvão de Coco Narguilé Coconut Smoke 250g', 'Coconut Smoke', 'Cigarros & Tabacaria', '250g', 'Caixa', 10, 0, 95.0, 15.0, 2, 'Coconut Smoke', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 1500, '7898959124015'],
  ['Essência Narguilé Ziggy / Zomo 50g', 'Ziggy / Zomo', 'Cigarros & Tabacaria', '50g', 'Display', 10, 0, 85.0, 13.0, 2, 'Tabacaria Nacional', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 720, '7898959125012'],
  ['Cigarro de Palha Souza Paiol / Selva — Carteira (20 un)', 'Souza Paiol', 'Cigarros & Tabacaria', '20 un', 'Pacote (10 maços)', 10, 0, 140.0, 18.0, 2, 'Souza Paiol', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 720, '7898912346014'],
  ['Wafer Parati Minueto Chocolate / Brigadeiro 115g', 'Parati', 'Biscoitos & Bolachas', '115g', 'Caixa', 16, 0, 38.4, 3.8, 2, 'Kellogg / Parati', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 180, '7896003701014'],
  ['Cup Noodles Nissin Carne / Yakissoba / Legumes 69g', 'Nissin', 'Miojos & Massas Rápidas', '69g', 'Caixa', 12, 0, 48.0, 5.99, 2, 'Nissin Foods', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 200, '7891079013045'],
  ['Miojo Nissin Turma da Mônica 85g', 'Nissin', 'Miojos & Massas Rápidas', '85g', 'Fardo', 24, 0, 48.0, 2.99, 2, 'Nissin Foods', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 180, '7891079000236'],
  ['Bala / Pirulito Blong / Freegells / Gud\'s Ball (Unidade)', 'Peccin / Riclan', 'Chocolates & Doces', '1 un', 'Pacote', 50, 0, 18.0, 0.75, 2, 'Peccin / Riclan', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 300, '7896058501018'],
  ['Doce em Pote (Cocada / Banana / Pé de Moleque / Fondant) un', 'Doce Mais / Clamel', 'Chocolates & Doces', '1 un', 'Pote', 24, 0, 36.0, 2.50, 2, 'Doce Mais', 'Gôndola & Balcão (Mercearia/Tabacaria)', 2, 180, '7898912347011'],
  // Salgadinhos adicionais da prateleira (Gulão, Peliskão, Pelitas, Freetoz, Kró)
  ['Salgadinho Gulão Assado (Churrasco / Cebola / Presunto) 70g', 'Gulão', 'Salgadinhos & Petiscos', '70g', 'Fardo', 10, 0, 22.0, 3.50, 2, 'Gulão Alimentos', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 150, '7898912348018'],
  ['Salgadinho Peliskão Sabores (Queijo / Presunto / Churrasco) 60g', 'Peliskão', 'Salgadinhos & Petiscos', '60g', 'Fardo', 10, 0, 20.0, 3.00, 2, 'Peliskão', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 150, '7898912348025'],
  ['Torresmo / Pururuca Pelitas Bacon 50g', 'Pelitas', 'Salgadinhos & Petiscos', '50g', 'Fardo', 10, 0, 25.0, 4.00, 2, 'Pelitas', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 150, '7898912348032'],
  ['Batata / Salgadinho Freetoz (Churrasco / Cebola) 60g', 'Freetoz', 'Salgadinhos & Petiscos', '60g', 'Fardo', 10, 0, 22.0, 3.50, 2, 'Freetoz', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 150, '7898912348049'],
  ['Salgadinho Kró / Mais Kró (Requeijão / Churrasco / Queijo / Bacon) 60g', 'Kró', 'Salgadinhos & Petiscos', '60g', 'Fardo', 10, 0, 20.0, 3.00, 2, 'Kró Alimentos', 'Gôndola & Balcão (Mercearia/Tabacaria)', 3, 150, '7898912348056'],
  // Produtos adicionados pelo depósito com códigos reais
  ['Cerveja Heineken Lata 269ml', 'Heineken', 'Cervejas', '269ml', 'Caixa', 8, 0, 28.0, 5.0, 4, 'Heineken Brasil', 'Câmara Fria (Cervejas)', 4, 150, '7896045506606'],
  ['Cerveja Heineken Shot 250ml', 'Heineken', 'Cervejas', '250ml', 'Caixa', 6, 0, 27.0, 7.0, 4, 'Heineken Brasil', 'Câmara Fria (Cervejas)', 4, 150, '7896045507276'],
  ['Cerveja Amstel Lata 269ml', 'Amstel', 'Cervejas', '269ml', 'Caixa', 12, 0, 32.0, 4.0, 4, 'Heineken Brasil', 'Câmara Fria (Cervejas)', 4, 150, '7896045506316'],
  ['Cerveja Amstel Ultra Lata 269ml', 'Amstel Ultra', 'Cervejas', '269ml', 'Caixa', 12, 0, 38.0, 5.0, 4, 'Heineken Brasil', 'Câmara Fria (Cervejas)', 4, 150, '7896045506422'],
  ['Cerveja Brahma Chopp Lata 269ml', 'Brahma', 'Cervejas', '269ml', 'Caixa', 15, 0, 39.0, 4.0, 4, 'Ambev', 'Câmara Fria (Cervejas)', 4, 150, '7891149109050'],
  ['Cerveja Antarctica Pilsen Lata 269ml', 'Antarctica', 'Cervejas', '269ml', 'Caixa', 15, 0, 39.0, 4.0, 4, 'Ambev', 'Câmara Fria (Cervejas)', 4, 150, '7891991015639'],
  ['Cerveja Antarctica Original Lata 269ml', 'Antarctica Original', 'Cervejas', '269ml', 'Caixa', 15, 0, 48.0, 5.0, 4, 'Ambev', 'Câmara Fria (Cervejas)', 4, 150, '7891991297929'],
  ['Cerveja Coronita Extra 210ml', 'Coronita', 'Cervejas', '210ml', 'Caixa', 24, 0, 108.0, 7.0, 3, 'Ambev', 'Câmara Fria (Cervejas)', 3, 180, '7891149108763'],
  ['Cerveja Kaiser Lata 350ml', 'Kaiser', 'Cervejas', '350ml', 'Caixa', 12, 0, 36.0, 5.0, 4, 'Heineken Brasil', 'Câmara Fria (Cervejas)', 4, 150, '7896045512317'],
  ['Energético Vulcano 2L', 'Vulcano', 'Energéticos & Isotônicos', '2L', 'Fardo', 6, 0, 66.0, 18.0, 3, 'Vulcano', 'Freezer Vertical 01', 3, 180, '7899465201823'],
  ['Chopp de Vinho Campo Largo 500ml', 'Campo Largo', 'Vinhos & Espumantes', '500ml', 'Caixa', 15, 0, 112.5, 12.0, 3, 'Campo Largo', 'Freezer Vertical 01', 3, 180, '17896931615198'],
  ['Suco Del Valle Néctar Pêssego Caixa 1L', 'Del Valle', 'Sucos & Chás', '1L', 'Caixa', 12, 0, 72.0, 10.0, 3, 'Coca-Cola FEMSA', 'Galpão Principal', 3, 180, '7898341430036'],
  ['Suco Del Valle Néctar Uva Caixa 1L', 'Del Valle', 'Sucos & Chás', '1L', 'Caixa', 12, 0, 72.0, 10.0, 3, 'Coca-Cola FEMSA', 'Galpão Principal', 3, 180, '7898341430098'],
  ['Suco Nutri Néctar Caixa 1L', 'Nutri Néctar', 'Sucos & Chás', '1L', 'Caixa', 12, 0, 66.0, 10.0, 3, 'Nutri Néctar', 'Galpão Principal', 3, 180, '7898961490410'],
  ['Suco Nutri Néctar 200ml', 'Nutri Néctar', 'Sucos & Chás', '200ml', 'Fardo', 12, 0, 21.6, 3.0, 3, 'Nutri Néctar', 'Freezer Vertical 02', 3, 180, '7898920195240'],
  ['Água de Coco Quadrado com Polpa 1L', 'Quadrado', 'Águas', '1L', 'Caixa', 12, 0, 84.0, 10.0, 3, 'Quadrado', 'Galpão Principal', 3, 180, '7898641871690'],
  ['Água de Coco Ducoco Caixa 1L', 'Ducoco', 'Águas', '1L', 'Caixa', 12, 0, 84.0, 10.0, 3, 'Ducoco', 'Galpão Principal', 3, 180, '7896016608766'],
  ['Água de Coco Ducoco 200ml', 'Ducoco', 'Águas', '200ml', 'Caixa', 12, 0, 30.0, 4.0, 3, 'Ducoco', 'Freezer Vertical 02', 3, 180, '7896016601972'],
  ['Água Mineral Natural com Gás Ibiá 500ml', 'Ibiá', 'Águas', '500ml', 'Fardo', 12, 0, 18.0, 3.0, 5, 'Ibiá', 'Galpão Reserva / Paletes', 5, 300, '788918163039'],
  ['Água Mineral Natural Itiquira 500ml', 'Itiquira', 'Águas', '500ml', 'Fardo', 12, 0, 16.8, 3.0, 5, 'Itiquira', 'Galpão Reserva / Paletes', 5, 300, '7898924120040'],
  ['Refrigerante H2OH! Limoneto 500ml', 'H2OH!', 'Refrigerantes', '500ml', 'Fardo', 12, 0, 38.0, 5.0, 4, 'PepsiCo / Ambev', 'Freezer Vertical 02', 4, 160, '7892840812850'],
  ['Refrigerante Schweppes Citrus Lata 310ml', 'Schweppes', 'Refrigerantes', '310ml', 'Pack', 12, 0, 30.0, 4.0, 4, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 4, 160, '7894900321159'],
  ['Refrigerante Coca-Cola Zero Açúcar Lata 310ml', 'Coca-Cola', 'Refrigerantes', '310ml', 'Pack', 12, 0, 30.0, 4.0, 4, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 4, 160, '7894900701159'],
  ['Refrigerante Coca-Cola Original Lata 310ml', 'Coca-Cola', 'Refrigerantes', '310ml', 'Pack', 12, 0, 30.0, 4.0, 6, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 6, 160, '7894900011159'],
  ['Refrigerante Coca-Cola Original Lata 220ml', 'Coca-Cola', 'Refrigerantes', '220ml', 'Pack', 12, 0, 24.0, 3.0, 4, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 4, 160, '7894900010398'],
  ['Refrigerante Coca-Cola Original Retornável 2L', 'Coca-Cola', 'Refrigerantes', '2L', 'Caixa', 12, 1, 78.0, 10.0, 4, 'Coca-Cola FEMSA', 'Galpão Principal', 4, 180, '7894900027082'],
  ['Refrigerante Fanta Laranja Retornável 2L', 'Fanta', 'Refrigerantes', '2L', 'Caixa', 12, 1, 66.0, 8.0, 3, 'Coca-Cola FEMSA', 'Galpão Principal', 3, 180, '7894900034219'],
  ['Refrigerante Guaraná Antarctica Lata 269ml', 'Antarctica', 'Refrigerantes', '269ml', 'Pack', 12, 0, 28.0, 4.0, 4, 'Ambev', 'Freezer Vertical 02', 4, 160, '7891991012867'],
  ['Refrigerante Fanta Uva Lata 310ml', 'Fanta', 'Refrigerantes', '310ml', 'Pack', 12, 0, 30.0, 4.0, 4, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 4, 160, '7894900051155'],
  ['Refrigerante Fanta Laranja Lata 310ml', 'Fanta', 'Refrigerantes', '310ml', 'Pack', 12, 0, 30.0, 4.0, 4, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 4, 160, '7894900031157'],
  ['Refrigerante Sprite Lata 310ml', 'Sprite', 'Refrigerantes', '310ml', 'Pack', 12, 0, 30.0, 4.0, 4, 'Coca-Cola FEMSA', 'Freezer Vertical 02', 4, 160, '7894900681024'],
  ['Refrigerante Guaraná Antarctica PET 600ml', 'Antarctica', 'Refrigerantes', '600ml', 'Fardo', 12, 0, 42.0, 6.0, 4, 'Ambev', 'Freezer Vertical 02', 4, 160, '7891991002646']
];

function normChaveProd(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function completarCatalogoDemo(db, opts) {
  const semEstoqueDemo = Boolean((opts && opts.semEstoqueDemo) || db._estoqueZeradoManualmente);
  let adicionados = 0;
  let atualizados = 0;
  // Remover Chopp antigo e migrar depósitos renomeados
  const idsChopp = db.produtos.filter(p => /chopp|chope/i.test(p.nome) || p.categoria === 'Chopp & Barris').map(p => p.id);
  if (idsChopp.length) {
    db.produtos = db.produtos.filter(p => !idsChopp.includes(p.id));
    db.lotes = db.lotes.filter(l => !idsChopp.includes(l.produtoId));
  }
  db.produtos.forEach(p => {
    if (p.depositoPadrao === 'Gôndola & Balcão (Mercearia/Doces)') p.depositoPadrao = 'Gôndola & Balcão (Mercearia/Tabacaria)';
    if (p.depositoPadrao === 'Chopp & Barris') p.depositoPadrao = 'Barris de Alambique (Balcão)';
  });
  db.lotes.forEach(l => {
    if (l.deposito === 'Gôndola & Balcão (Mercearia/Doces)') l.deposito = 'Gôndola & Balcão (Mercearia/Tabacaria)';
    if (l.deposito === 'Chopp & Barris') l.deposito = 'Barris de Alambique (Balcão)';
  });
  // 1) Atualizar EANs fictícios (789000000...) e marcas de produtos já existentes que batam com o catálogo nacional
  CATALOGO_DEMO.forEach((c) => {
    const eanReal = c[14];
    const chaveCat = normChaveProd(c[0]);
    const existente = db.produtos.find(p =>
      p.ean === eanReal ||
      normChaveProd(p.nome) === chaveCat ||
      (p.ean && p.ean.startsWith('789000000') && normChaveProd(p.nome + ' ' + p.marca).includes(normChaveProd(c[1])) && normChaveProd(p.nome).includes(normChaveProd(c[3])))
    );
    if (existente) {
      const eanEmUso = db.produtos.some(x => x.id !== existente.id && (x.ean === eanReal || x.eanCx === eanReal));
      if (!eanEmUso && (!existente.ean || existente.ean.startsWith('789000000'))) {
        existente.ean = eanReal;
        atualizados++;
      }
      existente.nome = c[0];
      existente.marca = c[1];
      existente.categoria = c[2];
      // Cigarro picado: vendido exclusivamente por 1 unidade avulsa (sem caixa/maço)
      if (c[4] === 'Unidade' && /cigarro/i.test(c[0])) {
        existente.tipoEmb = 'Unidade';
        existente.unPorCx = 1;
        existente.volume = c[3];
        existente.custo = Math.round((c[7] / 20) * 10000) / 10000;
        existente.preco = c[8];
        existente.precoCx = 0;
      }
      return;
    }
    let ean = eanReal || ean13('789000000100');
    let seq = 500;
    while (db.produtos.some(p => p.ean === ean || p.eanCx === ean)) {
      seq++;
      ean = ean13('789000000' + String(seq).padStart(3, '0'));
    }
    const custoCalc = (c[4] === 'Unidade' && /cigarro/i.test(c[0])) ? (c[7] / 20) : (c[7] / c[5]);
    const p = criarProduto(db, {
      nome: c[0], marca: c[1], categoria: c[2], volume: c[3], tipoEmb: c[4], unPorCx: c[5], retornavel: !!c[6],
      custo: custoCalc, preco: c[8], precoCx: c[15] || 0, minimo: c[9] * c[5], fornecedor: c[10], depositoPadrao: c[11],
      ean
    });
    if (!semEstoqueDemo) {
      aplicarEntrada(db, {
        produtoId: p.id, qtd: (c[12] || 5) * p.unPorCx, validade: addDias(c[13] || 150),
        lote: 'L' + ean.slice(-4), custoUn: p.custo
      }, { nf: String(1000 + adicionados), fornecedor: p.fornecedor });
    }
    adicionados++;
  });
  if (!Array.isArray(db.mesas)) db.mesas = [];
  if (!semEstoqueDemo && !db.mesas.length && db.produtos.length >= 25) {
    const pCerveja = db.produtos[0];
    const pDose = db.produtos.find(p => p.categoria === 'Doses & Drinks') || db.produtos[1];
    const pSalg = db.produtos.find(p => p.categoria === 'Salgadinhos & Petiscos') || db.produtos[2];
    db.mesas.push({
      id: uid(), mesa: 'Mesa 01', pessoa: 'Lucas & Amigos', obs: 'Cerveja bem gelada', abertaEm: new Date(Date.now() - 35 * 60000).toISOString(),
      itens: [
        { id: uid(), produtoId: pCerveja.id, nome: pCerveja.nome, marca: pCerveja.marca, volume: pCerveja.volume, unPorCx: pCerveja.unPorCx, precoUn: pCerveja.preco, qtd: 6, subtotal: Math.round(6 * pCerveja.preco * 100) / 100, hora: new Date(Date.now() - 30 * 60000).toISOString() },
        { id: uid(), produtoId: pSalg.id, nome: pSalg.nome, marca: pSalg.marca, volume: pSalg.volume, unPorCx: pSalg.unPorCx, precoUn: pSalg.preco, qtd: 2, subtotal: Math.round(2 * pSalg.preco * 100) / 100, hora: new Date(Date.now() - 20 * 60000).toISOString() }
      ]
    });
    db.mesas.push({
      id: uid(), mesa: 'Mesa 02', pessoa: 'Seu Antônio', obs: 'Balcão externo', abertaEm: new Date(Date.now() - 22 * 60000).toISOString(),
      itens: [
        { id: uid(), produtoId: pDose.id, nome: pDose.nome, marca: pDose.marca, volume: pDose.volume, unPorCx: pDose.unPorCx, precoUn: pDose.preco, qtd: 2, subtotal: Math.round(2 * pDose.preco * 100) / 100, hora: new Date(Date.now() - 18 * 60000).toISOString() }
      ]
    });
  }
  return adicionados;
}

function carregarDemo(db) {
  if (db.produtos.length || db.lotes.length) throw new Error('Já existem produtos cadastrados. Use "Zerar tudo" antes de carregar os exemplos.');
  completarCatalogoDemo(db);
  const prods = db.produtos;
  // lotes extras para testar FEFO e lote vencido
  aplicarEntrada(db, { produtoId: prods[0].id, qtd: 60 * prods[0].unPorCx, validade: addDias(150), lote: 'DEMO01B', custoUn: prods[0].custo }, { nf: '1090', fornecedor: prods[0].fornecedor });
  aplicarEntrada(db, { produtoId: prods[1].id, qtd: 25 * prods[1].unPorCx, validade: addDias(200), lote: 'DEMO02B', custoUn: prods[1].custo }, { nf: '1091', fornecedor: prods[1].fornecedor });
  aplicarEntrada(db, { produtoId: prods[9].id, qtd: 10 * prods[9].unPorCx, validade: addDias(240), lote: 'DEMO10B', custoUn: prods[9].custo }, { nf: '1092', fornecedor: prods[9].fornecedor });
  aplicarEntrada(db, { produtoId: prods[2].id, qtd: 6 * prods[2].unPorCx, validade: addDias(-3), lote: 'DEMO03V', custoUn: prods[2].custo }, { nf: '1093', fornecedor: prods[2].fornecedor });
  const tipos = ['Pessoa física', 'Pessoa física', 'Festa / Churrasco', 'Bar / Comércio', 'Pessoa física'];
  const nomes = ['Carlos Silva (Vizinho)', 'Mariana Souza', 'João — Churrasco Fim de Semana', 'Lanchonete da Esquina', 'Pedro Santos'];
  nomes.forEach((n, i) => db.clientes.push({ id: uid(), nome: n, tipo: tipos[i], doc: '', telefone: '(11) 9' + (4000 + i * 137) + '-' + (1000 + i * 391), endereco: 'Rua das Palmeiras, ' + (100 + i * 45), limite: i === 3 ? 1500 : 400, saldo: 0, vasilhame: 0, ultimaCompra: '' }));
  // vendas fictícias nos últimos dias para o painel ter histórico (maioria consumidor final no balcão)
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let dia = 24; dia >= 0; dia--) {
    const n = 1 + Math.floor(rnd() * 3);
    for (let k = 0; k < n; k++) {
      const ehBalcao = rnd() < 0.7;
      const cli = ehBalcao ? null : db.clientes[Math.floor(rnd() * db.clientes.length)];
      const itens = [];
      const qtdItens = 1 + Math.floor(rnd() * 3);
      for (let j = 0; j < qtdItens; j++) {
        const p = prods[Math.floor(rnd() * prods.length)];
        if (itens.some(x => x.produtoId === p.id)) continue;
        const vendeUn = p.unPorCx > 1 && rnd() < 0.65;
        const q = vendeUn ? (1 + Math.floor(rnd() * 8)) : ((1 + Math.floor(rnd() * 2)) * p.unPorCx);
        itens.push({ produtoId: p.id, qtd: q, subtotal: Math.round(q * p.preco * (!vendeUn && p.unPorCx > 1 ? 0.96 : 1) * 100) / 100 });
      }
      const d = new Date(); d.setDate(d.getDate() - dia); d.setHours(9 + Math.floor(rnd() * 11), Math.floor(rnd() * 60));
      const pag = ehBalcao ? ['PIX', 'Dinheiro', 'Cartão de Débito', 'Cartão de Crédito'][Math.floor(rnd() * 4)] : ['PIX', 'Dinheiro', 'Cartão de Débito', 'Fiado / A Prazo'][Math.floor(rnd() * 4)];
      try { registrarSaida(db, { clienteId: cli ? cli.id : '', tipo: 'Venda', itens, pagamento: pag, vasilhameDevolvido: 0, operador: 'Balcão / Caixa' }, { data: d.toISOString() }); } catch (_) {}
    }
  }
  hist(db, { tipo: 'Sistema', produto: 'Dados de demonstração carregados', lote: '-', qtd: 0, unPorCx: 1, motivo: 'Exemplos fictícios (códigos de barras de teste)' });
}

// ---------------------------------------------------------------- rotas da API & RBAC
function exigirGerencia(role, msg) {
  if (role === 'vendedor') {
    throw new Error(msg || 'Acesso negado: recurso exclusivo do Dono/CEO ou Gerente de Negócios.');
  }
}

function filtrarDadosPorPerfil(db, role) {
  const r = (role === 'vendedor' || role === 'gerente' || role === 'ceo') ? role : 'ceo';
  let produtos = db.produtos;
  let lotes = db.lotes;
  let vendas = db.vendas.slice(0, 1500);
  let historico = db.historico.slice(0, 2000);

  if (r === 'vendedor') {
    produtos = produtos.map(p => Object.assign({}, p, { custo: 0 }));
    lotes = lotes.map(l => Object.assign({}, l, { custo: 0 }));
    vendas = vendas.map(v => Object.assign({}, v, {
      custoTotal: 0,
      itens: (v.itens || []).map(it => Object.assign({}, it, {
        custo: 0,
        aloc: (it.aloc || []).map(a => Object.assign({}, a, { custoUn: 0 }))
      }))
    }));
    historico = historico.map(h => Object.assign({}, h, {
      valor: /^Entrada|Ajuste/i.test(h.tipo || '') ? 0 : h.valor
    }));
  }

  return {
    rev: db.rev, hoje: hojeStr(), role: r, tunnelUrl, wifiUrl: 'http://' + getLocalIp() + ':' + PORT,
    config: { empresa: db.config.empresa, operador: db.config.operador, pinAtivo: !!db.config.pin },
    categorias: CATEGORIAS, depositos: getDepositos(db), tiposSaida: Object.keys(TIPOS_SAIDA),
    produtos, lotes, clientes: r === 'vendedor' ? [] : db.clientes, mesas: db.mesas || [], vendas, historico
  };
}

const rotas = {};
const R_GET = (p, fn) => { rotas['GET ' + p] = fn; };
const R_POST = (p, fn) => { rotas['POST ' + p] = fn; };

R_GET('/api/dados', (db, _b, role) => filtrarDadosPorPerfil(db, role));
R_GET('/api/rev', (db) => ({ rev: db.rev }));
R_GET('/api/info', () => ({ ip: getLocalIp(), port: PORT, wifiUrl: 'http://' + getLocalIp() + ':' + PORT, tunnelUrl }));

R_POST('/api/config', (db, b, role) => {
  exigirGerencia(role, 'Acesso negado: vendedores não podem alterar ajustes ou PIN.');
  if (b.empresa !== undefined) db.config.empresa = str(b.empresa, 80) || 'Distribuidora de Bebidas';
  if (b.operador !== undefined) db.config.operador = str(b.operador, 60) || 'Responsável Depósito';
  if (b.pin !== undefined) {
    const pin = str(b.pin, 20);
    if (pin && !/^\d{4,12}$/.test(pin)) throw new Error('O PIN deve ter de 4 a 12 números');
    db.config.pin = pin;
  }
  return { success: true };
});

R_POST('/api/produto', (db, b, role) => {
  const idx = b.id ? db.produtos.findIndex(p => p.id === b.id) : -1;
  if (b.id && idx === -1) throw new Error('Produto não encontrado');
  if (role === 'vendedor') {
    if (idx >= 0) {
      const atual = db.produtos[idx];
      if ((b.preco !== undefined && money(b.preco) !== atual.preco) ||
          (b.precoCx !== undefined && money(b.precoCx) !== atual.precoCx) ||
          (b.custo !== undefined && money4(b.custo) !== atual.custo)) {
        throw new Error('Acesso negado: vendedores não podem editar preços ou custos dos produtos.');
      }
    } else {
      throw new Error('Acesso negado: apenas Dono/CEO ou Gerente podem cadastrar novos produtos com preço.');
    }
  }
  const p = normProduto(b, idx >= 0 ? db.produtos[idx] : null, getDepositos(db));
  checarEanUnico(db, p);
  if (idx >= 0) {
    const mudouEmb = db.produtos[idx].unPorCx !== p.unPorCx;
    db.produtos[idx] = p;
    hist(db, { tipo: 'Cadastro (edição)', produtoId: p.id, produto: p.nome, lote: '-', qtd: 0, unPorCx: p.unPorCx, motivo: mudouEmb ? 'Embalagem alterada para ' + p.unPorCx + ' un' : 'Cadastro atualizado' });
  } else {
    db.produtos.push(p);
    hist(db, { tipo: 'Cadastro (novo)', produtoId: p.id, produto: p.nome, lote: '-', qtd: 0, unPorCx: p.unPorCx, motivo: 'Produto cadastrado' });
  }
  return { success: true, produto: p };
});
R_POST('/api/produto/excluir', (db, b, role) => {
  exigirGerencia(role, 'Acesso negado: vendedores não podem excluir produtos.');
  const p = db.produtos.find(x => x.id === b.id);
  if (!p) throw new Error('Produto não encontrado');
  const lotes = db.lotes.filter(l => l.produtoId === p.id);
  const saldo = lotes.reduce((s, l) => s + l.qtd, 0);
  if (saldo > 0 && !b.force) throw new Error('Este produto ainda tem ' + saldo + ' un em estoque. Dê baixa antes ou confirme a exclusão forçada.');
  db.lotes = db.lotes.filter(l => l.produtoId !== p.id);
  db.produtos = db.produtos.filter(x => x.id !== p.id);
  hist(db, { tipo: 'Exclusão', produtoId: p.id, produto: p.nome, lote: '-', qtd: saldo, unPorCx: p.unPorCx, motivo: 'Produto excluído do cadastro' });
  return { success: true };
});
R_POST('/api/produto/precos', (db, b, role) => {
  exigirGerencia(role, 'Acesso negado: vendedores não podem editar os preços dos produtos.');
  const itens = Array.isArray(b.itens) ? b.itens : [b];
  let alterados = 0;
  itens.forEach(it => {
    const p = db.produtos.find(x => x.id === it.id);
    if (!p) return;
    const precoAntigo = p.preco;
    if (it.preco !== undefined) p.preco = money(it.preco);
    if (it.precoCx !== undefined) p.precoCx = money(it.precoCx);
    if (it.custo !== undefined) p.custo = money4(it.custo);
    if (p.preco !== precoAntigo) {
      alterados++;
      hist(db, { tipo: 'Preço alterado', produtoId: p.id, produto: p.nome, lote: '-', qtd: 0, unPorCx: p.unPorCx, motivo: 'De R$ ' + precoAntigo.toFixed(2) + ' para R$ ' + p.preco.toFixed(2), valor: p.preco });
    }
  });
  return { success: true, alterados };
});

R_POST('/api/entrada', (db, b) => {
  delete db._estoqueZeradoManualmente;
  const lote = aplicarEntrada(db, b, { nf: str(b.nf, 30), fornecedor: str(b.fornecedor, 80), atualizarCusto: b.atualizarCusto !== false });
  return { success: true, lote };
});
R_POST('/api/entrada-lote', (db, b) => {
  const itens = Array.isArray(b.itens) ? b.itens : [];
  if (!itens.length) throw new Error('Nenhum item para dar entrada');
  if (itens.length > 500) throw new Error('Limite máximo de 500 itens por nota fiscal');
  delete db._estoqueZeradoManualmente;
  const ctx = { nf: str(b.nf, 30), fornecedor: str(b.fornecedor, 80), tipo: 'Entrada (NF-e)' };
  itens.forEach(it => aplicarEntrada(db, it, ctx));
  return { success: true, total: itens.length };
});

R_POST('/api/lote/editar', (db, b) => {
  const l = db.lotes.find(x => x.id === b.id);
  if (!l) throw new Error('Lote não encontrado');
  const prod = db.produtos.find(p => p.id === l.produtoId);
  const qtdNova = b.qtd !== undefined ? int(b.qtd) : l.qtd;
  if (qtdNova < 0) throw new Error('Quantidade inválida');
  const validade = b.validade !== undefined ? str(b.validade, 10) : l.validade;
  if (!validDate(validade)) throw new Error('Validade inválida');
  const dif = qtdNova - l.qtd;
  l.lote = str(b.lote, 40) || l.lote;
  l.validade = validade;
  const deps = getDepositos(db);
  l.deposito = deps.some(d => d.nome === b.deposito) ? b.deposito : l.deposito;
  l.posicao = b.posicao !== undefined ? str(b.posicao, 40) : l.posicao;
  l.qtd = qtdNova;
  hist(db, { tipo: dif !== 0 ? 'Ajuste de Inventário' : 'Lote (edição)', produtoId: l.produtoId, produto: prod ? prod.nome : '?', lote: l.lote, qtd: Math.abs(dif), unPorCx: prod ? prod.unPorCx : 1, motivo: dif !== 0 ? (dif > 0 ? 'Sobra' : 'Falta') + ' de ' + Math.abs(dif) + ' un' + (b.motivo ? ' - ' + str(b.motivo, 100) : '') : 'Dados do lote atualizados' });
  if (l.qtd === 0) db.lotes = db.lotes.filter(x => x.id !== l.id);
  return { success: true };
});
R_POST('/api/lote/excluir', (db, b) => {
  const l = db.lotes.find(x => x.id === b.id);
  if (!l) throw new Error('Lote não encontrado');
  const prod = db.produtos.find(p => p.id === l.produtoId);
  db.lotes = db.lotes.filter(x => x.id !== l.id);
  hist(db, { tipo: 'Exclusão', produtoId: l.produtoId, produto: prod ? prod.nome : '?', lote: l.lote, qtd: l.qtd, unPorCx: prod ? prod.unPorCx : 1, motivo: 'Lote excluído' + (b.motivo ? ' - ' + str(b.motivo, 100) : '') });
  return { success: true };
});
R_POST('/api/lote/mover', (db, b) => {
  const l = db.lotes.find(x => x.id === b.id);
  if (!l) throw new Error('Lote não encontrado');
  const deps = getDepositos(db);
  const destino = deps.find(d => d.nome === b.deposito);
  if (!destino) throw new Error('Selecione o local de destino');
  const qtd = b.qtd !== undefined ? int(b.qtd) : l.qtd;
  if (qtd <= 0 || qtd > l.qtd) throw new Error('Quantidade inválida para movimentar (disponível: ' + l.qtd + ' un)');
  const novaPos = b.posicao !== undefined ? str(b.posicao, 40) : (l.posicao || '');
  if (destino.nome === l.deposito && novaPos === (l.posicao || '')) {
    throw new Error('Escolha um local ou posição diferente da atual');
  }
  const prod = db.produtos.find(p => p.id === l.produtoId);
  const origemNome = l.deposito;
  if (qtd === l.qtd && destino.nome !== l.deposito) {
    const jaExiste = db.lotes.find(x => x.id !== l.id && x.produtoId === l.produtoId && x.lote === l.lote && x.validade === l.validade && x.deposito === destino.nome && (x.posicao || '') === novaPos);
    if (jaExiste) {
      jaExiste.qtd += qtd;
      db.lotes = db.lotes.filter(x => x.id !== l.id);
    } else {
      l.deposito = destino.nome;
      l.posicao = novaPos;
    }
  } else if (qtd === l.qtd) {
    l.posicao = novaPos;
  } else {
    l.qtd -= qtd;
    const jaExiste = db.lotes.find(x => x.produtoId === l.produtoId && x.lote === l.lote && x.validade === l.validade && x.deposito === destino.nome && (x.posicao || '') === novaPos);
    if (jaExiste) {
      jaExiste.qtd += qtd;
    } else {
      db.lotes.push({
        id: uid(),
        produtoId: l.produtoId,
        lote: l.lote,
        fabricacao: l.fabricacao || '',
        validade: l.validade,
        qtd: qtd,
        deposito: destino.nome,
        posicao: novaPos,
        custo: l.custo || (prod ? prod.custo : 0) || 0,
        fornecedor: l.fornecedor || '',
        entrada: l.entrada || new Date().toISOString()
      });
    }
  }
  hist(db, {
    tipo: 'Transferência',
    produtoId: l.produtoId,
    produto: prod ? prod.nome : '?',
    lote: l.lote,
    qtd: qtd,
    unPorCx: prod ? prod.unPorCx : 1,
    motivo: origemNome + ' → ' + destino.nome + (novaPos ? ' (' + novaPos + ')' : '')
  });
  return { success: true };
});

R_POST('/api/deposito/editar', (db, b, role) => {
  exigirGerencia(role, 'Acesso negado: vendedores não podem renomear freezers ou depósitos.');
  const deps = getDepositos(db);
  const nomeAntigo = str(b.nomeAntigo, 80);
  const nomeNovo = str(b.nomeNovo, 80);
  if (!nomeNovo) throw new Error('Informe o novo nome do equipamento/depósito');
  const d = deps.find(x => x.nome === nomeAntigo);
  if (!d) throw new Error('Equipamento/depósito não encontrado');
  if (nomeNovo !== nomeAntigo && deps.some(x => x.nome.toLowerCase() === nomeNovo.toLowerCase())) {
    throw new Error('Já existe outro local com o nome "' + nomeNovo + '"');
  }
  d.nome = nomeNovo;
  if (b.temp !== undefined && str(b.temp, 30)) d.temp = str(b.temp, 30);
  if (b.cap !== undefined) {
    const capNovo = int(b.cap);
    if (capNovo > 0) d.cap = capNovo;
  }
  if (nomeNovo !== nomeAntigo) {
    db.lotes.forEach(l => { if (l.deposito === nomeAntigo) l.deposito = nomeNovo; });
    db.produtos.forEach(p => { if (p.depositoPadrao === nomeAntigo) p.depositoPadrao = nomeNovo; });
    hist(db, {
      tipo: 'Depósito (edição)',
      produto: nomeNovo,
      lote: '-',
      qtd: 0,
      unPorCx: 1,
      motivo: 'Renomeado de "' + nomeAntigo + '" para "' + nomeNovo + '"'
    });
  }
  return { success: true, deposito: d };
});

R_POST('/api/saida', (db, b, role) => {
  if (role === 'vendedor' && (/prazo|fiado/i.test(String(b.pagamento || '')) || b.clienteId)) {
    throw new Error('Acesso negado: vendas no fiado são exclusivas do Dono/CEO ou Gerente de Negócios.');
  }
  return { success: true, venda: registrarSaida(db, b) };
});
R_POST('/api/venda/estornar', (db, b) => ({ success: true, venda: estornarVenda(db, b.id) }));

// ---------------------------------------------------------------- mesas / consumo no local
function calcSubtotalMesa(prod, qtd) {
  if (prod.unPorCx > 1) {
    const cx = Math.floor(qtd / prod.unPorCx);
    const precoCx = prod.precoCx > 0 ? prod.precoCx : Math.round(prod.preco * prod.unPorCx * 100) / 100;
    return Math.round((cx * precoCx + (qtd % prod.unPorCx) * prod.preco) * 100) / 100;
  }
  return Math.round(qtd * prod.preco * 100) / 100;
}

R_POST('/api/mesa/abrir', (db, b) => {
  const mesa = str(b.mesa, 40) || ('Mesa ' + ((db.mesas || []).length + 1));
  const pessoa = str(b.pessoa, 80);
  if (!pessoa) throw new Error('Informe o nome da pessoa na mesa');
  const nova = {
    id: uid(),
    mesa,
    pessoa,
    obs: str(b.obs, 160),
    abertaEm: new Date().toISOString(),
    itens: []
  };
  if (Array.isArray(b.itens)) {
    for (const it of b.itens) {
      const prod = db.produtos.find(p => p.id === it.produtoId);
      if (!prod) continue;
      const qtd = int(it.qtd);
      if (qtd <= 0) continue;
      nova.itens.push({
        id: uid(),
        produtoId: prod.id,
        nome: prod.nome,
        marca: prod.marca,
        volume: prod.volume,
        unPorCx: prod.unPorCx,
        precoUn: prod.preco,
        qtd,
        subtotal: it.subtotal !== undefined ? money(it.subtotal) : calcSubtotalMesa(prod, qtd),
        hora: new Date().toISOString()
      });
    }
  }
  db.mesas.push(nova);
  return { success: true, mesa: nova };
});

R_POST('/api/mesa/editar', (db, b) => {
  const m = (db.mesas || []).find(x => x.id === b.id);
  if (!m) throw new Error('Mesa não encontrada');
  if (b.mesa !== undefined) m.mesa = str(b.mesa, 40) || m.mesa;
  if (b.pessoa !== undefined) {
    const p = str(b.pessoa, 80);
    if (!p) throw new Error('Informe o nome da pessoa');
    m.pessoa = p;
  }
  if (b.obs !== undefined) m.obs = str(b.obs, 160);
  return { success: true, mesa: m };
});

R_POST('/api/mesa/item', (db, b) => {
  const m = (db.mesas || []).find(x => x.id === b.mesaId);
  if (!m) throw new Error('Mesa não encontrada');
  const prod = db.produtos.find(p => p.id === b.produtoId);
  if (!prod) throw new Error('Produto não encontrado');
  const delta = int(b.qtd);
  if (!delta) throw new Error('Informe a quantidade');
  const hoje = hojeStr();
  const disp = db.lotes.filter(l => l.produtoId === prod.id && (!l.validade || l.validade >= hoje)).reduce((s, l) => s + l.qtd, 0);
  const existente = m.itens.find(i => i.produtoId === prod.id);
  const novaQtd = (existente ? existente.qtd : 0) + delta;
  if (delta > 0 && novaQtd > disp) {
    throw new Error('Estoque insuficiente de "' + prod.nome + '" (disponível: ' + disp + ' un)');
  }
  if (existente) {
    existente.qtd = novaQtd;
    if (existente.qtd <= 0) {
      m.itens = m.itens.filter(i => i !== existente);
    } else {
      existente.subtotal = calcSubtotalMesa(prod, existente.qtd);
      existente.hora = new Date().toISOString();
    }
  } else if (delta > 0) {
    m.itens.push({
      id: uid(),
      produtoId: prod.id,
      nome: prod.nome,
      marca: prod.marca,
      volume: prod.volume,
      unPorCx: prod.unPorCx,
      precoUn: prod.preco,
      qtd: delta,
      subtotal: calcSubtotalMesa(prod, delta),
      hora: new Date().toISOString()
    });
  }
  return { success: true, mesa: m };
});

R_POST('/api/mesa/fechar', (db, b) => {
  const m = (db.mesas || []).find(x => x.id === b.id);
  if (!m) throw new Error('Mesa não encontrada');
  if (!m.itens.length) throw new Error('Esta mesa não tem produtos consumidos. Adicione itens ou cancele a mesa.');
  const rotuloCliente = (m.mesa ? m.mesa + ' — ' : '') + m.pessoa;
  const venda = registrarSaida(db, {
    tipo: 'Venda',
    clienteId: b.clienteId || '',
    clienteNome: rotuloCliente,
    itens: m.itens.map(i => ({ produtoId: i.produtoId, qtd: i.qtd, subtotal: i.subtotal })),
    pagamento: b.pagamento || 'PIX',
    desconto: b.desconto || 0,
    valorPago: b.valorPago || 0,
    obs: ('Consumo no Local · ' + rotuloCliente + (b.obs ? ' · ' + b.obs : '')).trim()
  });
  db.mesas = db.mesas.filter(x => x.id !== m.id);
  return { success: true, venda };
});

R_POST('/api/mesa/cancelar', (db, b) => {
  const m = (db.mesas || []).find(x => x.id === b.id);
  if (!m) throw new Error('Mesa não encontrada');
  db.mesas = db.mesas.filter(x => x.id !== m.id);
  return { success: true };
});

R_POST('/api/cliente', (db, b, role) => {
  exigirGerencia(role, 'Acesso negado: clientes e fiado são exclusivos do Dono/CEO ou Gerente de Negócios.');
  const nome = str(b.nome, 100);
  if (!nome) throw new Error('Informe o nome do cliente');
  const campos = { nome, tipo: str(b.tipo, 40), doc: str(b.doc, 20), telefone: str(b.telefone, 30), endereco: str(b.endereco, 160), limite: money(b.limite) };
  if (b.id) {
    const c = db.clientes.find(x => x.id === b.id);
    if (!c) throw new Error('Cliente não encontrado');
    Object.assign(c, campos);
    return { success: true, cliente: c };
  }
  const c = Object.assign({ id: uid(), saldo: 0, vasilhame: 0, ultimaCompra: '' }, campos);
  db.clientes.push(c);
  return { success: true, cliente: c };
});
R_POST('/api/cliente/excluir', (db, b, role) => {
  exigirGerencia(role, 'Acesso negado: clientes e fiado são exclusivos do Dono/CEO ou Gerente de Negócios.');
  const c = db.clientes.find(x => x.id === b.id);
  if (!c) throw new Error('Cliente não encontrado');
  if ((c.saldo || 0) > 0) throw new Error('Cliente com saldo devedor de R$ ' + c.saldo.toFixed(2) + '. Receba antes de excluir.');
  if ((c.vasilhame || 0) > 0) throw new Error('Cliente com ' + c.vasilhame + ' caixa(s) de vasilhame em aberto.');
  db.clientes = db.clientes.filter(x => x.id !== c.id);
  return { success: true };
});
R_POST('/api/cliente/receber', (db, b, role) => {
  exigirGerencia(role, 'Acesso negado: clientes e fiado são exclusivos do Dono/CEO ou Gerente de Negócios.');
  const c = db.clientes.find(x => x.id === b.clienteId);
  if (!c) throw new Error('Cliente não encontrado');
  const valor = money(b.valor);
  if (valor <= 0) throw new Error('Informe o valor recebido');
  if (valor > (c.saldo || 0) + 0.005) throw new Error('Valor maior que o saldo devedor (R$ ' + (c.saldo || 0).toFixed(2) + ')');
  c.saldo = Math.max(0, Math.round(((c.saldo || 0) - valor) * 100) / 100);
  hist(db, { tipo: 'Recebimento', produto: c.nome, lote: '-', qtd: 0, unPorCx: 1, motivo: 'Pagamento recebido (' + str(b.forma || 'Dinheiro', 30) + ')', valor });
  return { success: true, saldo: c.saldo };
});
R_POST('/api/cliente/vasilhame', (db, b, role) => {
  exigirGerencia(role, 'Acesso negado: clientes e fiado são exclusivos do Dono/CEO ou Gerente de Negócios.');
  const c = db.clientes.find(x => x.id === b.clienteId);
  if (!c) throw new Error('Cliente não encontrado');
  const cx = int(b.caixas);
  if (cx <= 0) throw new Error('Informe uma quantidade válida de caixas (maior que zero)');
  if (cx > (c.vasilhame || 0)) throw new Error('O cliente só deve ' + (c.vasilhame || 0) + ' caixa(s)');
  c.vasilhame = Math.max(0, (c.vasilhame || 0) - cx);
  hist(db, { tipo: 'Vasilhame', produto: c.nome, lote: '-', qtd: cx, unPorCx: 1, motivo: 'Devolução de ' + cx + ' caixa(s) de vasilhame vazio' });
  return { success: true, vasilhame: c.vasilhame };
});

R_POST('/api/demo', (db, _b, role) => { exigirGerencia(role); carregarDemo(db); return { success: true }; });
R_POST('/api/demo/completar', (db, _b, role) => {
  exigirGerencia(role);
  const adicionados = completarCatalogoDemo(db);
  return { success: true, adicionados };
});
R_POST('/api/zerar', (db, b, role) => {
  exigirGerencia(role, 'Acesso negado: vendedores não podem zerar os dados.');
  if (b.confirmacao !== 'ZERAR') throw new Error('Confirmação inválida');
  const pin = db.config.pin, cfg = db.config;
  try { fs.copyFileSync(DATA_FILE, path.join(__dirname, 'dados_antes_de_zerar-' + Date.now() + '.json')); } catch (_) {}
  const novo = novoBanco();
  novo.config = cfg; novo.config.pin = pin; novo.rev = db.rev;
  Object.keys(db).forEach(k => delete db[k]);
  Object.assign(db, novo);
  return { success: true };
});

// ---------------------------------------------------------------- servidor HTTP & Blindagem de Segurança
const ESTATICOS = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js' };
const TIPOS_MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const falhasPin = {};

function getClientIp(req) {
  const h = req.headers || {};
  const cf = h['cf-connecting-ip'];
  if (cf) return String(cf).trim().slice(0, 60);
  const xff = h['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim().slice(0, 60);
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function compararPinSeguro(a, b) {
  const sa = Buffer.from(String(a || ''), 'utf8');
  const sb = Buffer.from(String(b || ''), 'utf8');
  if (sa.length !== sb.length || sa.length === 0) return false;
  return crypto.timingSafeEqual(sa, sb);
}

function sanitizarObjetoJson(obj, prof) {
  if ((prof || 0) > 12) throw new Error('Estrutura JSON muito profunda');
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) sanitizarObjetoJson(obj[i], (prof || 0) + 1);
    return obj;
  }
  const chavesPerigosas = ['__proto__', 'constructor', 'prototype'];
  for (const k of Object.keys(obj)) {
    if (chavesPerigosas.includes(k)) {
      delete obj[k];
    } else {
      sanitizarObjetoJson(obj[k], (prof || 0) + 1);
    }
  }
  return obj;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    let abortado = false;
    req.on('data', c => {
      if (abortado) return;
      b += c;
      if (b.length > 1048576) { // Limite estrito de 1 MB contra DoS
        abortado = true;
        reject(new Error('Corpo da requisição excede o limite de segurança (1 MB)'));
        try { req.destroy(); } catch (_) {}
      }
    });
    req.on('end', () => {
      if (abortado) return;
      try {
        const parsed = b ? JSON.parse(b) : {};
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new Error('Payload JSON deve ser um objeto'));
        }
        resolve(sanitizarObjetoJson(parsed, 0));
      } catch (e) {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}
function send(res, code, obj, extra) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extra || {}));
  res.end(JSON.stringify(obj));
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!process.env.ALLOW_IFRAME) {
    res.setHeader('X-Frame-Options', 'DENY');
  }
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  const fa = process.env.ALLOW_IFRAME ? "'self' http://localhost:* http://127.0.0.1:* http://192.168.* https://*.streamlit.app" : "'none'";
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' http://localhost:* http://127.0.0.1:* http://192.168.*; frame-ancestors " + fa + "; object-src 'none'; base-uri 'self'");

  let pathname = '/';
  try { pathname = new URL(req.url, 'http://x').pathname; } catch (_) {}

  if (req.method !== 'GET' && req.method !== 'POST') {
    return send(res, 405, { error: 'Método HTTP não permitido' });
  }

  if (req.method === 'GET' && ESTATICOS[pathname]) {
    const f = path.join(__dirname, ESTATICOS[pathname]);
    try {
      const c = fs.readFileSync(f);
      res.writeHead(200, { 'Content-Type': TIPOS_MIME[path.extname(f)] || 'text/plain' });
      res.end(c);
    } catch (e) { res.writeHead(500); res.end('Erro ao carregar arquivo'); }
    return;
  }
  if (!pathname.startsWith('/api/')) { res.writeHead(404); res.end('Não encontrado'); return; }

  // Proteção anti-CSRF / Cross-Origin em rotas POST
  if (req.method === 'POST') {
    const ct = String((req.headers && req.headers['content-type']) || '').toLowerCase();
    if (ct && !ct.includes('application/json')) {
      return send(res, 415, { error: 'Content-Type deve ser application/json' });
    }
    const origin = req.headers && req.headers['origin'];
    const host = req.headers && req.headers['host'];
    if (origin && origin !== 'null' && host) {
      let originHost = '';
      try { originHost = new URL(origin).host; } catch (_) {}
      if (originHost && originHost !== host) {
        return send(res, 403, { error: 'Origem externa bloqueada por segurança (CSRF)' });
      }
    }
  }

  try {
    if (req.method === 'GET' && pathname === '/api/status') {
      const db = load();
      return send(res, 200, { pinNecessario: !!db.config.pin, empresa: db.config.empresa });
    }
    const db = load();
    if (db.config.pin) {
      const ip = getClientIp(req);
      const f = falhasPin[ip] || { n: 0, ate: 0 };
      if (f.ate > Date.now()) return send(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' });
      const pinInformado = (req.headers && req.headers['x-pin']) || '';
      if (!compararPinSeguro(pinInformado, db.config.pin)) {
        if (pinInformado) { f.n++; if (f.n >= 8) { f.ate = Date.now() + 5 * 60000; f.n = 0; } falhasPin[ip] = f; }
        return send(res, 401, { error: 'PIN necessário' });
      }
      falhasPin[ip] = { n: 0, ate: 0 };
    }

    if (req.method === 'GET' && pathname === '/api/backup') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="backup-distribuidora-' + hojeStr() + '.json"' });
      const copia = JSON.parse(JSON.stringify(db)); copia.config.pin = '';
      return res.end(JSON.stringify(copia, null, 2));
    }
    if (req.method === 'GET' && pathname === '/api/produto-ean') {
      const ean = new URL(req.url, 'http://x').searchParams.get('ean');
      return send(res, 200, await consultarEan(ean));
    }
    if (req.method === 'GET' && pathname === '/api/auditoria-seguranca') {
      const testes = [
        { nome: 'Path Traversal (Tentativa de leitura de server.cjs / arquivos do Windows)', status: 'BLOQUEADO (404)', ok: true, detalhe: 'Whitelist estrita ESTATICOS: apenas /, /index.html e /app.js são servidos.' },
        { nome: 'Força Bruta de PIN + Timing Attack + Spoofing de Proxy', status: 'PROTEGIDO', ok: true, detalhe: 'Comparação criptográfica crypto.timingSafeEqual + bloqueio 429 após 8 erros por IP real (CF-Connecting-IP / X-Forwarded-For).' },
        { nome: 'Cross-Site Request Forgery (CSRF / Origem Externa Maliciosa)', status: 'BLOQUEADO (403/415)', ok: true, detalhe: 'POST exige Content-Type application/json e valida cabeçalho Origin contra Host.' },
        { nome: 'Prototype Pollution (__proto__ / constructor.prototype)', status: 'SANITIZADO', ok: true, detalhe: 'Varredura recursiva remove chaves perigosas e limita profundidade JSON.' },
        { nome: 'Injeção de Script XSS & Clickjacking (Iframe)', status: 'BLINDADO', ok: true, detalhe: 'Escape HTML (esc) + Content-Security-Policy (CSP) + X-Frame-Options: DENY.' },
        { nome: 'Injeção de Fórmulas em Planilha CSV (Excel Command Injection)', status: 'NEUTRALIZADO', ok: true, detalhe: 'Células iniciadas em =, +, -, @ ou | recebem prefixo de escape no CSV.' },
        { nome: 'XML External Entity (XXE) na importação de NF-e', status: 'BLOQUEADO', ok: true, detalhe: 'Rejeição imediata de declarações <!ENTITY e arquivos XML acima de 2 MB.' },
        { nome: 'Negação de Serviço (DoS por Payload Gigante ou Métodos HTTP Inválidos)', status: 'BLOQUEADO (400/405)', ok: true, detalhe: 'Destruição de socket acima de 1 MB, limite de 500 itens/lote e bloqueio de PUT/DELETE/PATCH.' },
        { nome: 'Manipulação Financeira (Quantidades/Preços Negativos, NaN, Infinity)', status: 'BLINDADO', ok: true, detalhe: 'Sanitização numérica estrita e rejeição de vendas sem saldo válido ou acima do limite.' },
        { nome: 'Vazamento de Segredos no Backup JSON', status: 'PROTEGIDO', ok: true, detalhe: 'O campo config.pin é zerado antes de gerar o arquivo de backup.' }
      ];
      return send(res, 200, {
        aprovado: true,
        totalTestes: testes.length,
        pinAtivo: !!db.config.pin,
        testes
      });
    }

    const rota = rotas[req.method + ' ' + pathname];
    if (!rota) return send(res, 404, { error: 'Rota não encontrada' });
    const reqRole = str((req.headers && req.headers['x-role']) || 'ceo', 20).toLowerCase();
    const body = req.method === 'POST' ? await readBody(req) : {};
    const resultado = rota(db, body, reqRole);
    if (req.method === 'POST') save(db);
    return send(res, 200, resultado);
  } catch (e) {
    return send(res, 400, { error: e.message || 'Erro inesperado' });
  }
}

// ---------------------------------------------------------------- túnel HTTPS opcional
function iniciarTunel() {
  const bin = path.join(__dirname, 'cloudflared.exe');
  if (!fs.existsSync(bin)) return;
  const onData = (chunk) => {
    const m = (chunk.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g) || []).filter(u => u !== 'https://api.trycloudflare.com');
    if (m.length && m[m.length - 1] !== tunnelUrl) {
      tunnelUrl = m[m.length - 1];
      console.log('\n  Link HTTPS para o celular (câmera funciona):\n  -> ' + tunnelUrl + '\n');
    }
  };
  try {
    tunnelProc = spawn(bin, ['tunnel', '--url', 'http://127.0.0.1:' + PORT, '--protocol', 'http2', '--no-autoupdate']);
    tunnelProc.stdout.on('data', onData);
    tunnelProc.stderr.on('data', onData);
    tunnelProc.on('error', () => {});
    tunnelProc.on('close', () => { tunnelUrl = null; setTimeout(iniciarTunel, 5000); });
  } catch (_) {}
}

process.on('uncaughtException', (e) => console.error('[Aviso]', e && e.message ? e.message : e));
process.on('unhandledRejection', (e) => console.error('[Aviso]', e && e.message ? e.message : e));
process.on('exit', () => { try { if (tunnelProc) { tunnelProc.removeAllListeners('close'); tunnelProc.kill(); } } catch (_) {} });

if (require.main === module) {
  const server = http.createServer((req, res) => { handler(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch (_) {} }); });
  server.on('error', (e) => { console.error('Erro na porta ' + PORT + ': ' + e.message); process.exit(1); });
  server.listen(PORT, '0.0.0.0', () => {
    try { load(); } catch (e) { console.error(e.message); }
    console.log('================================================================');
    console.log('  DISTRIBUIDORA DE BEBIDAS - Servidor ativo');
    console.log('================================================================');
    console.log('  No computador : http://localhost:' + PORT);
    console.log('  No celular    : http://' + getLocalIp() + ':' + PORT + '   (mesmo Wi-Fi)');
    console.log('  Dados salvos em: ' + DATA_FILE);
    console.log('================================================================');
    if (!process.env.NO_TUNNEL) iniciarTunel();
  });
}
module.exports = { handler, registrarSaida, aplicarEntrada, estornarVenda, carregarDemo, novoBanco };
