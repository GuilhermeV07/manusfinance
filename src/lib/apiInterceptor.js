// src/lib/apiInterceptor.js
//
// ManusFinance rodava com um backend Express (server.js) que lia/escrevia
// num usuarios.json. Esse arquivo substitui o server.js por completo: ele
// intercepta o `window.fetch` global e, toda vez que alguma página chama
// `fetch(\`${API_URL}/api/...\`)`, responde localmente usando o Supabase
// (Postgres + Auth + RLS) em vez de bater numa API própria.
//
// Por quê assim, e não reescrevendo cada página?
// As ~15 páginas do app já fazem `fetch(...)`, leem `.ok`/`.json()` e
// tratam sucesso/erro no formato que o server.js sempre devolveu
// ({ sucesso, erro, token, transacao, saldo, ... }). Interceptando o
// fetch e devolvendo exatamente esse mesmo formato, a UI inteira continua
// funcionando sem precisar tocar em nenhuma página — só trocamos o que
// está "por trás" do fetch.
//
// Qualquer chamada que NÃO seja para /api/... (ex: /locales/pt/common.json)
// passa direto pro fetch original, sem interferência.

import { supabase } from "./supabaseClient";

const MOEDAS_VALIDAS = ["BRL", "USD", "EUR", "GBP"];
const PLANOS_VALIDOS = ["gratis", "premium"];
const LIMITE_HISTORICO_GRATIS = 3;
const LIMITE_METAS_GRATIS = 3;

const originalFetch = window.fetch.bind(window);

// ---------- utilidades de data (idênticas às do antigo server.js) ----------
function dataHoje() {
  const agora = new Date();
  const ano = agora.getFullYear();
  const mes = String(agora.getMonth() + 1).padStart(2, "0");
  const dia = String(agora.getDate()).padStart(2, "0");
  return `${ano}-${mes}-${dia}`;
}

function formatarDataLocal(date) {
  const ano = date.getFullYear();
  const mes = String(date.getMonth() + 1).padStart(2, "0");
  const dia = String(date.getDate()).padStart(2, "0");
  return `${ano}-${mes}-${dia}`;
}

function ultimoDiaDoMes(ano, mes) {
  return new Date(ano, mes, 0).getDate();
}

function normalizarDataReferencia(valor) {
  if (typeof valor === "string" && /^\d{4}-\d{2}-\d{2}$/.test(valor)) {
    return valor;
  }
  return dataHoje();
}

function calcularJanela(periodo, hojeStr = dataHoje()) {
  const hoje = normalizarDataReferencia(hojeStr);
  const [anoStr, mesStr, diaStr] = hoje.split("-");
  const ano = Number(anoStr);
  const mes = Number(mesStr);
  const dia = Number(diaStr);

  if (periodo === "mes") {
    const ultimoDia = ultimoDiaDoMes(ano, mes);
    return {
      dataInicio: `${anoStr}-${mesStr}-01`,
      dataFim: `${anoStr}-${mesStr}-${String(ultimoDia).padStart(2, "0")}`,
    };
  }

  const inicio = new Date(ano, mes - 1, dia);

  if (periodo === "1m") {
    inicio.setMonth(inicio.getMonth() - 1);
  } else if (periodo === "3m") {
    inicio.setMonth(inicio.getMonth() - 3);
  } else if (periodo === "6m") {
    inicio.setMonth(inicio.getMonth() - 6);
  } else if (periodo === "ano") {
    inicio.setFullYear(inicio.getFullYear() - 1);
  } else {
    const ultimoDia = ultimoDiaDoMes(ano, mes);
    return {
      dataInicio: `${anoStr}-${mesStr}-01`,
      dataFim: `${anoStr}-${mesStr}-${String(ultimoDia).padStart(2, "0")}`,
    };
  }

  return { dataInicio: formatarDataLocal(inicio), dataFim: hoje };
}

function dentroDoPeriodo(dataStr, dataInicio, dataFim) {
  return dataStr >= dataInicio && dataStr <= dataFim;
}

function calcularSaldo(transacoes) {
  return (transacoes || []).reduce((acc, t) => {
    const valor = Number(t.valor) || 0;
    if (t.tipo === "deposito" || t.tipo === "transferenciaEntrada") {
      return acc + valor;
    }
    if (t.tipo === "saque" || t.tipo === "transferenciaSaida") {
      return acc - valor;
    }
    return acc;
  }, 0);
}

// ---------- resposta "fake" compatível com a Fetch API ----------
class ApiResponse {
  constructor(body, status = 200) {
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this._body = body;
  }
  async json() {
    return this._body;
  }
}

function ok(body, status = 200) {
  return new ApiResponse(body, status);
}
function erro(mensagem, status = 400, extra = {}) {
  return new ApiResponse({ erro: mensagem, ...extra }, status);
}

// Traduz um erro do Postgres/PostgREST para a mesma mensagem que o
// server.js devolvia, quando possível.
function mensagemDoErroSupabase(error, fallback) {
  return error?.message || fallback;
}

// ---------- autenticação ----------
async function getUsuarioAtual() {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;

  const { data: profile } = await supabase
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .single();

  if (!profile) return null;

  return { authUser: user, profile };
}

function autenticado(handler) {
  return async (req) => {
    const usuario = await getUsuarioAtual();
    if (!usuario) {
      return erro("Token não fornecido ou inválido. Faça login novamente.", 401);
    }
    return handler(req, usuario);
  };
}

// ---------- helpers de leitura ----------
async function listarTransacoes(userId) {
  const { data, error } = await supabase
    .from("transacoes")
    .select("*")
    .eq("user_id", userId)
    .order("data", { ascending: true });
  if (error) throw error;
  return (data || []).map(paraTransacaoJson);
}

function paraTransacaoJson(t) {
  return {
    id: t.id,
    tipo: t.tipo,
    valor: Number(t.valor),
    moeda: t.moeda || "BRL",
    descricao: t.descricao || "",
    data: t.data,
    categoria: t.categoria || "Geral",
  };
}

function paraContaReceberJson(c) {
  return {
    id: c.id,
    cliente: c.cliente,
    valor: Number(c.valor),
    moeda: c.moeda || "BRL",
    vencimento: c.vencimento,
    descricao: c.descricao || "",
    status: c.status,
    dataRecebimento: c.data_recebimento,
    dataUltimaCobranca: c.data_ultima_cobranca,
  };
}

function paraContaPagarJson(c) {
  return {
    id: c.id,
    titulo: c.titulo,
    tipo: c.tipo || "geral",
    valor: Number(c.valor),
    moeda: c.moeda || "BRL",
    vencimento: c.vencimento,
    descricao: c.descricao || "",
    status: c.status,
    dataPagamento: c.data_pagamento,
    dataCriacao: c.data_criacao,
  };
}

function paraMetaJson(m) {
  return {
    id: m.id,
    titulo: m.titulo,
    valorAlvo: Number(m.valor_alvo),
    valorAtual: Number(m.valor_atual),
    dataMeta: m.data_meta,
    descricao: m.descricao || "",
    moeda: m.moeda || "BRL",
    dataCriacao: m.data_criacao,
  };
}

// =========================================================
// ROTAS PÚBLICAS
// =========================================================

async function handleRegister(req) {
  const { nome, email, senha, plano, moeda } = req.body || {};

  if (!nome || !email || !senha) {
    return erro("Preencha todos os campos");
  }

  const planoFinal = plano === "premium" ? "premium" : "gratis";
  const moedaFinal = MOEDAS_VALIDAS.includes(moeda) ? moeda : "BRL";

  const { data, error } = await supabase.auth.signUp({
    email,
    password: senha,
    options: { data: { nome, plano: planoFinal, moeda: moedaFinal } },
  });

  if (error) {
    const msg = /already registered|already exists/i.test(error.message)
      ? "Este email já está cadastrado"
      : error.message;
    return erro(msg, 400);
  }

  let session = data.session;

  // Se a confirmação de e-mail estiver ativada no projeto, signUp não
  // devolve sessão. Tentamos logar na hora — só funciona se a confirmação
  // estiver desativada (recomendado em dev; veja README).
  if (!session) {
    const loginResp = await supabase.auth.signInWithPassword({ email, password: senha });
    session = loginResp.data.session;
  }

  if (!session) {
    return ok({
      sucesso: true,
      token: null,
      precisaConfirmarEmail: true,
      user: { nome, email, plano: planoFinal, moedaAtual: moedaFinal },
    }, 201);
  }

  return ok(
    {
      sucesso: true,
      token: session.access_token,
      user: {
        id: session.user.id,
        nome,
        email,
        plano: planoFinal,
        moedaAtual: moedaFinal,
      },
    },
    201
  );
}

async function handleLogin(req) {
  const { email, senha } = req.body || {};
  if (!email || !senha) {
    return erro("Preencha email e senha");
  }

  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password: senha,
  });

  if (error) {
    const msg = /invalid login credentials/i.test(error.message)
      ? "Email ou senha incorretos."
      : error.message;
    return erro(msg, 401);
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("*")
    .eq("id", data.user.id)
    .single();

  return ok({
    sucesso: true,
    token: data.session.access_token,
    user: {
      id: data.user.id,
      nome: profile?.nome || "",
      email,
      plano: profile?.plano || "gratis",
      moedaAtual: profile?.moeda_atual || "BRL",
    },
  });
}

async function handleLogout() {
  await supabase.auth.signOut();
  return ok({ sucesso: true });
}

// =========================================================
// USUÁRIO / PLANO / MOEDA
// =========================================================

const handleUsuarioMe = autenticado(async (_req, { authUser, profile }) => {
  return ok({
    id: authUser.id,
    nome: profile.nome,
    email: profile.email,
    plano: profile.plano,
    moedaAtual: profile.moeda_atual,
  });
});

async function handleUsuarioMoeda() {
  return erro(
    "A moeda da conta é definida no cadastro e não pode ser alterada. Para usar outra moeda, crie uma nova conta.",
    403
  );
}

const handleUsuarioPlano = autenticado(async (req, { authUser, profile }) => {
  const { plano } = req.body || {};
  if (!PLANOS_VALIDOS.includes(plano)) {
    return erro("Plano inválido");
  }

  const { error } = await supabase
    .from("profiles")
    .update({ plano })
    .eq("id", authUser.id);

  if (error) return erro(mensagemDoErroSupabase(error, "Erro ao atualizar plano"));

  return ok({ sucesso: true, plano, moedaAtual: profile.moeda_atual });
});

// =========================================================
// DASHBOARD
// =========================================================

const handleDashboard = autenticado(async (_req, { authUser, profile }) => {
  const transacoes = await listarTransacoes(authUser.id);
  const saldo = calcularSaldo(transacoes);

  return ok({
    usuario: { nome: profile.nome, email: profile.email },
    saldo,
    moedaAtual: profile.moeda_atual,
    transacoes,
  });
});

// =========================================================
// RELATÓRIOS
// =========================================================

const handleRelatorios = autenticado(async (req, { authUser, profile }) => {
  const transacoes = await listarTransacoes(authUser.id);
  const periodosValidos = ["mes", "1m", "3m", "6m", "ano"];
  const periodo = periodosValidos.includes(req.query.periodo) ? req.query.periodo : "mes";
  const hojeReferencia = normalizarDataReferencia(req.query.hoje);

  let dataInicio, dataFim;
  const regexData = /^\d{4}-\d{2}-\d{2}$/;
  if (
    req.query.dataInicio &&
    req.query.dataFim &&
    regexData.test(req.query.dataInicio) &&
    regexData.test(req.query.dataFim)
  ) {
    dataInicio = req.query.dataInicio;
    dataFim = req.query.dataFim;
  } else {
    const janela = calcularJanela(periodo, hojeReferencia);
    dataInicio = janela.dataInicio;
    dataFim = janela.dataFim;
  }

  const tiposReceita = ["deposito", "transferenciaEntrada"];
  const tiposDespesa = ["saque", "transferenciaSaida"];

  let totalReceitas = 0;
  let totalDespesas = 0;
  const despesasPorCategoria = {};
  const receitasPorCategoria = {};
  const evolucaoPorMes = {};

  const transacoesFiltradas = transacoes.filter(
    (t) => t.data && dentroDoPeriodo(t.data, dataInicio, dataFim)
  );

  transacoesFiltradas.forEach((t) => {
    const valor = Number(t.valor) || 0;
    const [ano, mes] = t.data.split("-").map(Number);
    const mesKey = `${ano}-${String(mes).padStart(2, "0")}`;

    if (!evolucaoPorMes[mesKey]) {
      evolucaoPorMes[mesKey] = { nome: mesKey, receitas: 0, despesas: 0 };
    }

    if (tiposReceita.includes(t.tipo)) {
      totalReceitas += valor;
      evolucaoPorMes[mesKey].receitas += valor;
      const categoria = t.categoria || t.descricao || "Receitas";
      receitasPorCategoria[categoria] = (receitasPorCategoria[categoria] || 0) + valor;
    }

    if (tiposDespesa.includes(t.tipo)) {
      totalDespesas += valor;
      evolucaoPorMes[mesKey].despesas += valor;
      const categoria = t.categoria || t.descricao || "Outros";
      despesasPorCategoria[categoria] = (despesasPorCategoria[categoria] || 0) + valor;
    }
  });

  const gastosPorCategoria = Object.entries(despesasPorCategoria)
    .map(([nome, valor]) => ({ nome, valor }))
    .sort((a, b) => b.valor - a.valor);

  const entradasPorCategoria = Object.entries(receitasPorCategoria)
    .map(([nome, valor]) => ({ nome, valor }))
    .sort((a, b) => b.valor - a.valor);

  const evolucaoMensal = Object.values(evolucaoPorMes).sort((a, b) => a.nome.localeCompare(b.nome));

  const temDados = transacoesFiltradas.length > 0;
  const labelsPeriodo = {
    mes: "este mês",
    "1m": "no último mês",
    "3m": "nos últimos 3 meses",
    "6m": "nos últimos 6 meses",
    ano: "no último ano",
  };
  const mensagem = temDados ? null : `Você ainda não registrou nenhuma transação ${labelsPeriodo[periodo]}.`;

  const sobra = totalReceitas - totalDespesas;
  const taxaEconomia = totalReceitas > 0 ? (sobra / totalReceitas) * 100 : 0;
  const saldoAtual = calcularSaldo(transacoes);

  return ok({
    periodo,
    dataInicio,
    dataFim,
    moedaAtual: profile.moeda_atual,
    saldoAtual,
    totalEntradas: totalReceitas,
    totalGastos: totalDespesas,
    totalReceitas,
    totalDespesas,
    sobra,
    taxaEconomia: Math.round(taxaEconomia),
    gastosPorCategoria,
    entradasPorCategoria,
    despesasPorCategoria: gastosPorCategoria,
    evolucaoMensal,
    temDados,
    mensagem,
    comparativoMensal: evolucaoMensal.map((m) => ({
      mes: m.nome,
      entradas: m.receitas,
      gastos: m.despesas,
    })),
  });
});

const handleMesesDisponiveis = autenticado(async (_req, { authUser, profile }) => {
  const transacoes = await listarTransacoes(authUser.id);
  const mesesSet = new Set();

  transacoes.forEach((t) => {
    if (t.data && /^\d{4}-\d{2}-\d{2}$/.test(t.data)) {
      mesesSet.add(t.data.slice(0, 7));
    }
  });

  const todosOsMeses = Array.from(mesesSet).sort().reverse();
  const plano = profile.plano;
  const limitado = plano === "gratis" && todosOsMeses.length > LIMITE_HISTORICO_GRATIS;
  const meses = plano === "gratis" ? todosOsMeses.slice(0, LIMITE_HISTORICO_GRATIS) : todosOsMeses;

  return ok({ meses, plano, limitado, totalDisponivel: todosOsMeses.length });
});

const handleRelatoriosGrafico = autenticado(async (req, { authUser, profile }) => {
  const transacoes = await listarTransacoes(authUser.id);
  const periodo = req.query.periodo || "mes";
  const hojeReferencia = normalizarDataReferencia(req.query.hoje);
  const { dataInicio, dataFim } = calcularJanela(periodo, hojeReferencia);
  const tiposReceita = ["deposito", "transferenciaEntrada"];
  const tiposDespesa = ["saque", "transferenciaSaida"];
  const dadosPorMes = {};

  transacoes.forEach((t) => {
    if (!t.data || t.data < dataInicio || t.data > dataFim) return;
    const [ano, mes] = t.data.split("-");
    const chave = `${ano}-${mes}`;
    const nomeMes = new Date(Number(ano), parseInt(mes, 10) - 1).toLocaleString("pt-BR", { month: "short" });

    if (!dadosPorMes[chave]) {
      dadosPorMes[chave] = { mes: nomeMes, entradas: 0, gastos: 0 };
    }

    const valor = Number(t.valor) || 0;
    if (tiposReceita.includes(t.tipo)) {
      dadosPorMes[chave].entradas += valor;
    } else if (tiposDespesa.includes(t.tipo)) {
      dadosPorMes[chave].gastos += valor;
    }
  });

  const comparativoMensal = Object.keys(dadosPorMes)
    .sort()
    .map((key) => dadosPorMes[key]);

  const gastosPorCategoria = {};
  transacoes.forEach((t) => {
    if (!t.data || t.data < dataInicio || t.data > dataFim) return;
    if (!tiposDespesa.includes(t.tipo)) return;
    const categoria = t.categoria || t.descricao || "Outros";
    const valor = Number(t.valor) || 0;
    gastosPorCategoria[categoria] = (gastosPorCategoria[categoria] || 0) + valor;
  });

  const categorias = Object.entries(gastosPorCategoria)
    .map(([nome, valor]) => ({ nome, valor }))
    .sort((a, b) => b.valor - a.valor);

  return ok({
    moedaAtual: profile.moeda_atual,
    comparativoMensal,
    gastosPorCategoria: categorias,
    totalEntradas: comparativoMensal.reduce((sum, m) => sum + m.entradas, 0),
    totalGastos: comparativoMensal.reduce((sum, m) => sum + m.gastos, 0),
  });
});

// =========================================================
// TRANSAÇÕES
// =========================================================

const handleCriarTransacao = autenticado(async (req, { authUser }) => {
  const { tipo, valor, descricao, data, categoria } = req.body || {};
  const numeroValor = Number(valor);

  if (!tipo || !Number.isFinite(numeroValor) || numeroValor <= 0) {
    return erro("Tipo e valor válidos são obrigatórios");
  }

  const { data: inserida, error } = await supabase
    .from("transacoes")
    .insert({
      tipo,
      valor: numeroValor,
      descricao: descricao || "",
      data: data || dataHoje(),
      categoria: categoria || descricao || "Geral",
      // user_id e moeda são preenchidos por trigger no banco
      user_id: authUser.id,
    })
    .select()
    .single();

  if (error) return erro(mensagemDoErroSupabase(error, "Erro ao criar transação"));

  const transacoes = await listarTransacoes(authUser.id);
  return ok({ sucesso: true, transacao: paraTransacaoJson(inserida), saldo: calcularSaldo(transacoes) });
});

const handleEditarTransacao = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);
  const { tipo, valor, descricao, data, categoria } = req.body || {};
  const numeroValor = Number(valor);

  if (!tipo || !Number.isFinite(numeroValor) || numeroValor <= 0) {
    return erro("Tipo e valor válidos são obrigatórios");
  }

  const { data: atualizada, error } = await supabase
    .from("transacoes")
    .update({
      tipo,
      valor: numeroValor,
      descricao: descricao ?? "",
      data: data || dataHoje(),
      categoria: categoria || descricao || "Geral",
    })
    .eq("id", id)
    .eq("user_id", authUser.id)
    .select()
    .single();

  if (error || !atualizada) {
    return erro(mensagemDoErroSupabase(error, "Transação não encontrada"), 404);
  }

  const transacoes = await listarTransacoes(authUser.id);
  return ok({ sucesso: true, transacao: paraTransacaoJson(atualizada), saldo: calcularSaldo(transacoes) });
});

const handleRemoverTransacao = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);

  const { data: removida, error } = await supabase
    .from("transacoes")
    .delete()
    .eq("id", id)
    .eq("user_id", authUser.id)
    .select()
    .single();

  if (error || !removida) {
    return erro(mensagemDoErroSupabase(error, "Transação não encontrada"), 404);
  }

  const transacoes = await listarTransacoes(authUser.id);
  return ok({ sucesso: true, removida: paraTransacaoJson(removida), saldo: calcularSaldo(transacoes) });
});

// =========================================================
// CONTAS A RECEBER
// =========================================================

const handleListarContasReceber = autenticado(async (_req, { authUser }) => {
  const { data, error } = await supabase
    .from("contas_receber")
    .select("*")
    .eq("user_id", authUser.id)
    .order("vencimento", { ascending: true });
  if (error) return erro(mensagemDoErroSupabase(error, "Erro ao listar contas a receber"));
  return ok((data || []).map(paraContaReceberJson));
});

const handleCriarContaReceber = autenticado(async (req, { authUser }) => {
  const { cliente, valor, vencimento, descricao } = req.body || {};
  if (!cliente || !valor || !vencimento) {
    return erro("Cliente, valor e vencimento são obrigatórios");
  }

  const { data: nova, error } = await supabase
    .from("contas_receber")
    .insert({
      cliente,
      valor: Number(valor),
      vencimento: String(vencimento).slice(0, 10),
      descricao: descricao || "",
      status: "pendente",
      user_id: authUser.id,
    })
    .select()
    .single();

  if (error) return erro(mensagemDoErroSupabase(error, "Erro ao criar conta a receber"));
  return ok(paraContaReceberJson(nova), 201);
});

const handleEditarContaReceber = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);
  const { cliente, valor, vencimento, descricao } = req.body || {};

  if (!cliente || !valor || !vencimento) {
    return erro("Cliente, valor e vencimento são obrigatórios");
  }
  const numeroValor = Number(valor);
  if (!Number.isFinite(numeroValor) || numeroValor <= 0) {
    return erro("Valor inválido");
  }

  const { data: atualizada, error } = await supabase
    .from("contas_receber")
    .update({
      cliente,
      valor: numeroValor,
      vencimento: String(vencimento).slice(0, 10),
      descricao: descricao ?? "",
    })
    .eq("id", id)
    .eq("user_id", authUser.id)
    .select()
    .single();

  if (error || !atualizada) {
    return erro(mensagemDoErroSupabase(error, "Conta não encontrada"), error ? 400 : 404);
  }

  return ok({ sucesso: true, conta: paraContaReceberJson(atualizada) });
});

const handlePagarContaReceber = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);

  const { data: conta } = await supabase
    .from("contas_receber")
    .select("*")
    .eq("id", id)
    .eq("user_id", authUser.id)
    .single();

  if (!conta) return erro("Conta não encontrada", 404);
  if (conta.status === "pago") return erro("Conta já está paga");

  const dataRecebimento = dataHoje();

  const { data: contaAtualizada, error: errUpdate } = await supabase
    .from("contas_receber")
    .update({ status: "pago", data_recebimento: dataRecebimento })
    .eq("id", id)
    .eq("user_id", authUser.id)
    .select()
    .single();

  if (errUpdate) return erro(mensagemDoErroSupabase(errUpdate, "Erro ao marcar como recebida"));

  const { data: novaTransacao, error: errTx } = await supabase
    .from("transacoes")
    .insert({
      tipo: "deposito",
      valor: conta.valor,
      descricao: `Recebimento: ${conta.cliente}`,
      data: dataRecebimento,
      categoria: "Contas a Receber",
      user_id: authUser.id,
    })
    .select()
    .single();

  if (errTx) return erro(mensagemDoErroSupabase(errTx, "Erro ao lançar transação"));

  const transacoes = await listarTransacoes(authUser.id);

  return ok({
    conta: paraContaReceberJson(contaAtualizada),
    transacao: paraTransacaoJson(novaTransacao),
    saldo: calcularSaldo(transacoes),
  });
});

const handleRemoverContaReceber = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);
  await supabase.from("contas_receber").delete().eq("id", id).eq("user_id", authUser.id);
  return ok({ sucesso: true });
});

// =========================================================
// CONTAS A PAGAR
// =========================================================

const handleListarContasPagar = autenticado(async (_req, { authUser }) => {
  const { data, error } = await supabase
    .from("contas_pagar")
    .select("*")
    .eq("user_id", authUser.id)
    .order("vencimento", { ascending: true });
  if (error) return erro(mensagemDoErroSupabase(error, "Erro ao listar contas a pagar"));
  return ok((data || []).map(paraContaPagarJson));
});

const handleCriarContaPagar = autenticado(async (req, { authUser }) => {
  const { titulo, tipo, valor, vencimento, descricao } = req.body || {};
  if (!titulo || !valor || !vencimento) {
    return erro("Título, valor e vencimento são obrigatórios");
  }

  const { data: nova, error } = await supabase
    .from("contas_pagar")
    .insert({
      titulo,
      tipo: tipo || "geral",
      valor: Number(valor),
      vencimento: String(vencimento).slice(0, 10),
      descricao: descricao || "",
      status: "pendente",
      data_criacao: dataHoje(),
      user_id: authUser.id,
    })
    .select()
    .single();

  if (error) return erro(mensagemDoErroSupabase(error, "Erro ao criar conta a pagar"));
  return ok(paraContaPagarJson(nova), 201);
});

const handleEditarContaPagar = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);
  const { titulo, tipo, valor, vencimento, descricao } = req.body || {};

  if (!titulo || !valor || !vencimento) {
    return erro("Título, valor e vencimento são obrigatórios");
  }
  const numeroValor = Number(valor);
  if (!Number.isFinite(numeroValor) || numeroValor <= 0) {
    return erro("Valor inválido");
  }

  const { data: atualizada, error } = await supabase
    .from("contas_pagar")
    .update({
      titulo,
      tipo: tipo || "geral",
      valor: numeroValor,
      vencimento: String(vencimento).slice(0, 10),
      descricao: descricao ?? "",
    })
    .eq("id", id)
    .eq("user_id", authUser.id)
    .select()
    .single();

  if (error || !atualizada) {
    return erro(mensagemDoErroSupabase(error, "Conta não encontrada"), error ? 400 : 404);
  }

  return ok({ sucesso: true, conta: paraContaPagarJson(atualizada) });
});

const handlePagarContaPagar = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);

  const { data: conta } = await supabase
    .from("contas_pagar")
    .select("*")
    .eq("id", id)
    .eq("user_id", authUser.id)
    .single();

  if (!conta) return erro("Conta não encontrada", 404);
  if (conta.status === "pago") return erro("Conta já está paga");

  const dataPagamento = dataHoje();

  const { data: contaAtualizada, error: errUpdate } = await supabase
    .from("contas_pagar")
    .update({ status: "pago", data_pagamento: dataPagamento })
    .eq("id", id)
    .eq("user_id", authUser.id)
    .select()
    .single();

  if (errUpdate) return erro(mensagemDoErroSupabase(errUpdate, "Erro ao marcar como paga"));

  const { data: novaTransacao, error: errTx } = await supabase
    .from("transacoes")
    .insert({
      tipo: "saque",
      valor: conta.valor,
      descricao: `Pagamento: ${conta.titulo}`,
      data: dataPagamento,
      categoria: conta.tipo || "Contas a Pagar",
      user_id: authUser.id,
    })
    .select()
    .single();

  if (errTx) return erro(mensagemDoErroSupabase(errTx, "Erro ao lançar transação"));

  const transacoes = await listarTransacoes(authUser.id);

  return ok({
    conta: paraContaPagarJson(contaAtualizada),
    transacao: paraTransacaoJson(novaTransacao),
    saldo: calcularSaldo(transacoes),
  });
});

const handleRemoverContaPagar = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);
  await supabase.from("contas_pagar").delete().eq("id", id).eq("user_id", authUser.id);
  return ok({ sucesso: true });
});

// =========================================================
// METAS
// =========================================================

const handleListarMetas = autenticado(async (_req, { authUser }) => {
  const { data, error } = await supabase
    .from("metas")
    .select("*")
    .eq("user_id", authUser.id)
    .order("data_meta", { ascending: true });
  if (error) return erro(mensagemDoErroSupabase(error, "Erro ao listar metas"));
  return ok((data || []).map(paraMetaJson));
});

const handleCriarMeta = autenticado(async (req, { authUser, profile }) => {
  const { titulo, valorAlvo, dataMeta, descricao } = req.body || {};
  if (!titulo || !valorAlvo || !dataMeta) {
    return erro("Título, valor alvo e data são obrigatórios");
  }

  if (profile.plano === "gratis") {
    const { count } = await supabase
      .from("metas")
      .select("id", { count: "exact", head: true })
      .eq("user_id", authUser.id);
    if ((count || 0) >= LIMITE_METAS_GRATIS) {
      return erro(
        `O plano grátis permite até ${LIMITE_METAS_GRATIS} metas. Faça upgrade para o Premium para criar metas ilimitadas.`,
        403,
        { limiteAtingido: true }
      );
    }
  }

  const { data: novaMeta, error } = await supabase
    .from("metas")
    .insert({
      titulo,
      valor_alvo: Number(valorAlvo),
      valor_atual: 0,
      data_meta: String(dataMeta).slice(0, 10),
      descricao: descricao || "",
      data_criacao: dataHoje(),
      user_id: authUser.id,
    })
    .select()
    .single();

  if (error) {
    // O trigger de limite no banco também pode barrar em corrida — trata igual.
    if (/plano grátis permite/i.test(error.message)) {
      return erro(error.message, 403, { limiteAtingido: true });
    }
    return erro(mensagemDoErroSupabase(error, "Erro ao criar meta"));
  }

  return ok(paraMetaJson(novaMeta), 201);
});

const handleEditarMeta = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);
  const { titulo, valorAlvo, dataMeta, descricao } = req.body || {};

  if (!titulo || !valorAlvo || !dataMeta) {
    return erro("Título, valor alvo e data são obrigatórios");
  }
  const numeroValorAlvo = Number(valorAlvo);
  if (!Number.isFinite(numeroValorAlvo) || numeroValorAlvo <= 0) {
    return erro("Valor alvo inválido");
  }

  const { data: metaAtual } = await supabase
    .from("metas")
    .select("*")
    .eq("id", id)
    .eq("user_id", authUser.id)
    .single();

  if (!metaAtual) return erro("Meta não encontrada", 404);

  if (numeroValorAlvo < Number(metaAtual.valor_atual || 0)) {
    return erro("Valor alvo não pode ser menor que o valor já aportado");
  }

  const { data: atualizada, error } = await supabase
    .from("metas")
    .update({
      titulo,
      valor_alvo: numeroValorAlvo,
      data_meta: String(dataMeta).slice(0, 10),
      descricao: descricao ?? "",
    })
    .eq("id", id)
    .eq("user_id", authUser.id)
    .select()
    .single();

  if (error) return erro(mensagemDoErroSupabase(error, "Erro ao editar meta"));

  return ok({ sucesso: true, meta: paraMetaJson(atualizada) });
});

const handleRemoverMeta = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);

  const { data: existente } = await supabase
    .from("metas")
    .select("id")
    .eq("id", id)
    .eq("user_id", authUser.id)
    .single();

  if (!existente) return erro("Meta não encontrada", 404);

  await supabase.from("metas").delete().eq("id", id).eq("user_id", authUser.id);
  return ok({ sucesso: true });
});

const handleAportarMeta = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);
  const valorNumero = Number(req.body?.valor);
  if (!Number.isFinite(valorNumero) || valorNumero <= 0) {
    return erro("Valor inválido");
  }

  const { data: meta } = await supabase
    .from("metas")
    .select("*")
    .eq("id", id)
    .eq("user_id", authUser.id)
    .single();
  if (!meta) return erro("Meta não encontrada", 404);

  const novoValorAtual = Number(meta.valor_atual || 0) + valorNumero;

  const { data: atualizada, error } = await supabase
    .from("metas")
    .update({ valor_atual: novoValorAtual })
    .eq("id", id)
    .eq("user_id", authUser.id)
    .select()
    .single();

  if (error) return erro(mensagemDoErroSupabase(error, "Erro ao aportar na meta"));

  return ok({ meta: paraMetaJson(atualizada) });
});

const handleDesaportarMeta = autenticado(async (req, { authUser }) => {
  const id = Number(req.params.id);
  const valorNumero = Number(req.body?.valor);
  if (!Number.isFinite(valorNumero) || valorNumero <= 0) {
    return erro("Valor inválido");
  }

  const { data: meta } = await supabase
    .from("metas")
    .select("*")
    .eq("id", id)
    .eq("user_id", authUser.id)
    .single();
  if (!meta) return erro("Meta não encontrada", 404);

  const novoValorAtual = Math.max(0, Number(meta.valor_atual || 0) - valorNumero);

  const { data: atualizada, error } = await supabase
    .from("metas")
    .update({ valor_atual: novoValorAtual })
    .eq("id", id)
    .eq("user_id", authUser.id)
    .select()
    .single();

  if (error) return erro(mensagemDoErroSupabase(error, "Erro ao desaportar da meta"));

  return ok({ meta: paraMetaJson(atualizada) });
});

// =========================================================
// ROTEADOR
// =========================================================

const ROTAS = [
  { method: "POST", pattern: /^\/api\/register$/, handler: handleRegister },
  { method: "POST", pattern: /^\/api\/login$/, handler: handleLogin },
  { method: "POST", pattern: /^\/api\/logout$/, handler: handleLogout },

  { method: "GET", pattern: /^\/api\/usuario\/me$/, handler: handleUsuarioMe },
  { method: "PATCH", pattern: /^\/api\/usuario\/moeda$/, handler: handleUsuarioMoeda },
  { method: "PATCH", pattern: /^\/api\/usuario\/plano$/, handler: handleUsuarioPlano },

  { method: "GET", pattern: /^\/api\/dashboard$/, handler: handleDashboard },

  { method: "GET", pattern: /^\/api\/relatorios$/, handler: handleRelatorios },
  { method: "GET", pattern: /^\/api\/relatorios\/meses-disponiveis$/, handler: handleMesesDisponiveis },
  { method: "GET", pattern: /^\/api\/relatorios\/grafico$/, handler: handleRelatoriosGrafico },

  { method: "POST", pattern: /^\/api\/transacao$/, handler: handleCriarTransacao },
  { method: "PUT", pattern: /^\/api\/transacao\/(\d+)$/, handler: handleEditarTransacao, params: ["id"] },
  { method: "DELETE", pattern: /^\/api\/transacao\/(\d+)$/, handler: handleRemoverTransacao, params: ["id"] },

  { method: "GET", pattern: /^\/api\/contas-receber$/, handler: handleListarContasReceber },
  { method: "POST", pattern: /^\/api\/contas-receber$/, handler: handleCriarContaReceber },
  { method: "PUT", pattern: /^\/api\/contas-receber\/(\d+)$/, handler: handleEditarContaReceber, params: ["id"] },
  {
    method: "PATCH",
    pattern: /^\/api\/contas-receber\/(\d+)\/pagar$/,
    handler: handlePagarContaReceber,
    params: ["id"],
  },
  {
    method: "DELETE",
    pattern: /^\/api\/contas-receber\/(\d+)$/,
    handler: handleRemoverContaReceber,
    params: ["id"],
  },

  { method: "GET", pattern: /^\/api\/contas-pagar$/, handler: handleListarContasPagar },
  { method: "POST", pattern: /^\/api\/contas-pagar$/, handler: handleCriarContaPagar },
  { method: "PUT", pattern: /^\/api\/contas-pagar\/(\d+)$/, handler: handleEditarContaPagar, params: ["id"] },
  {
    method: "PATCH",
    pattern: /^\/api\/contas-pagar\/(\d+)\/pagar$/,
    handler: handlePagarContaPagar,
    params: ["id"],
  },
  {
    method: "DELETE",
    pattern: /^\/api\/contas-pagar\/(\d+)$/,
    handler: handleRemoverContaPagar,
    params: ["id"],
  },

  { method: "GET", pattern: /^\/api\/metas$/, handler: handleListarMetas },
  { method: "POST", pattern: /^\/api\/metas$/, handler: handleCriarMeta },
  { method: "PUT", pattern: /^\/api\/metas\/(\d+)$/, handler: handleEditarMeta, params: ["id"] },
  { method: "DELETE", pattern: /^\/api\/metas\/(\d+)$/, handler: handleRemoverMeta, params: ["id"] },
  { method: "PATCH", pattern: /^\/api\/metas\/(\d+)\/aportar$/, handler: handleAportarMeta, params: ["id"] },
  { method: "PATCH", pattern: /^\/api\/metas\/(\d+)\/desaportar$/, handler: handleDesaportarMeta, params: ["id"] },
];

function montarRequest(url, options, match) {
  const method = (options?.method || "GET").toUpperCase();
  const params = {};
  if (match?.groups) {
    match.route.params?.forEach((nome, idx) => {
      params[nome] = match.groups[idx + 1];
    });
  }

  let body = {};
  if (options?.body) {
    try {
      body = JSON.parse(options.body);
    } catch {
      body = {};
    }
  }

  return { method, params, body, query: Object.fromEntries(url.searchParams) };
}

async function despachar(url, options) {
  const method = (options?.method || "GET").toUpperCase();

  for (const rota of ROTAS) {
    if (rota.method !== method) continue;
    const match = url.pathname.match(rota.pattern);
    if (!match) continue;

    const req = montarRequest(url, options, { groups: match, route: rota });
    try {
      return await rota.handler(req);
    } catch (e) {
      console.error(`Erro na rota ${method} ${url.pathname}:`, e);
      return erro(e?.message || "Erro interno inesperado", 500);
    }
  }

  return erro(`Rota não encontrada: ${method} ${url.pathname}`, 404);
}

let instalado = false;

export function installApiInterceptor() {
  if (instalado) return;
  instalado = true;

  window.fetch = async (input, options) => {
    const rawUrl = typeof input === "string" ? input : input?.url || "";
    const isApiCall = rawUrl.includes("/api/");

    if (!isApiCall) {
      return originalFetch(input, options);
    }

    const url = new URL(rawUrl, window.location.origin);
    return despachar(url, options);
  };
}
