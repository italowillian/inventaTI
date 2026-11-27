/**
 * =======================================================
 * InventaTI — Google Apps Script (back-end)
 * =======================================================
 * Substitua TODO o código do arquivo Código.gs por este.
 * (Se você criou o seguranca.gs antes, apague-o: tudo já está aqui.)
 *
 * SEGURANÇA
 * Em Configurações do projeto (engrenagem) > Propriedades do script, crie:
 *   HASH_SENHA = hash gerado em ferramentas/gerar-hash.html
 *   USUARIOS   = italo.resende,maria.silva,...   (separados por vírgula)
 *
 * Enquanto essas duas propriedades NÃO existirem, o script funciona aberto,
 * como antes (para o site atual não parar durante a troca).
 * Assim que existirem, toda leitura e gravação exige usuário e senha.
 *
 * Depois de colar: Implantar > Gerenciar implantações > lápis >
 * Versão: "Nova versão" > Implantar. A URL /exec continua a mesma.
 */

// =======================================================
// CONFIGURAÇÕES
// =======================================================
const NOME_ABA_EXATO = "RELATORIO DE MÁQUINARIO";
const NOME_ABA_HISTORICO = "HISTORICO";

function normalizarTexto(txt) {
  return (txt === null || txt === undefined ? "" : txt)
    .toString()
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

function texto_(valor) {
  return (valor === null || valor === undefined) ? "" : valor.toString().trim();
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function obterAbaPrincipal() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let aba = ss.getSheetByName(NOME_ABA_EXATO);
  if (!aba) {
    const abas = ss.getSheets();
    aba = abas.find(function (s) {
      const n = normalizarTexto(s.getName());
      return n.includes("relatorio") && n.includes("maquinario");
    }) || abas[0];
  }
  return aba;
}

/**
 * Descobre a posição de cada coluna pelo cabeçalho.
 * A busca é mais rígida que antes: "ip" não pode mais casar com
 * "equipamento" ou "tipo", e "máquina" só é usada se não houver "hostname".
 */
function mapearColunas_(cabecalhosBrutos) {
  const c = cabecalhosBrutos.map(normalizarTexto);
  const achar = function (teste) { return c.findIndex(teste); };
  const palavra = function (h, p) { return new RegExp("(^|[^a-z])" + p + "([^a-z]|$)").test(h); };

  let colHost = achar(function (h) { return h.includes("hostname"); });
  if (colHost === -1) colHost = achar(function (h) { return palavra(h, "maquina") || h === "host"; });

  return {
    data: achar(function (h) { return h.includes("carimbo") || palavra(h, "data"); }),
    setor: achar(function (h) { return h.includes("setor"); }),
    local: achar(function (h) { return h === "local" || h.includes("sala") || palavra(h, "local"); }),
    andar: achar(function (h) { return h.includes("andar"); }),
    coord: achar(function (h) { return h.includes("coordenador"); }),
    host: colHost,
    serie: achar(function (h) { return h.includes("serie"); }),
    patrimonio: achar(function (h) { return h.includes("patrimonio"); }),
    fabricante: achar(function (h) { return h.includes("fabricante") || h.includes("modelo"); }),
    ip: achar(function (h) { return palavra(h, "ip") || palavra(h, "ips") || h.includes("endereco ip"); }),
    office: achar(function (h) { return h.includes("office"); }),
    itom: achar(function (h) { return h.includes("itom"); })
  };
}

function detectarFabricante_(hostname) {
  const h = texto_(hostname).toUpperCase();
  if (h.includes("LENOVO") || h.indexOf("DHG") === 0) return "Lenovo";
  if (h.includes("DATEN") || h.indexOf("DTN") === 0) return "Daten";
  if (h.includes("DELL")) return "Dell";
  if (/(^|[-_])HP([-_]|$)/.test(h)) return "HP";
  return "Outros";
}

// =======================================================
// SEGURANÇA
// =======================================================
function lerSeguranca_() {
  const props = PropertiesService.getScriptProperties();
  const hash = texto_(props.getProperty("HASH_SENHA")).toLowerCase();
  const usuarios = texto_(props.getProperty("USUARIOS"))
    .split(",")
    .map(function (u) { return u.trim().toLowerCase(); })
    .filter(String);
  return { hash: hash, usuarios: usuarios, ativa: Boolean(hash && usuarios.length) };
}

function verificarAcesso_(usuario, chave) {
  const seg = lerSeguranca_();
  if (!seg.ativa) return { ok: true, modoAberto: true };
  const u = texto_(usuario).toLowerCase();
  if (seg.usuarios.indexOf(u) === -1) return { ok: false, erro: "usuario" };
  if (texto_(chave).toLowerCase() !== seg.hash) return { ok: false, erro: "senha" };
  return { ok: true };
}

// =======================================================
// ENDPOINT PRINCIPAL (GET E POST)
// =======================================================
function doGet(e) {
  const p = (e && e.parameter) || {};
  const acesso = verificarAcesso_(p.usuario, p.chave);

  // Tela de login do site
  if (p.acao === "login") {
    if (!acesso.ok) Utilities.sleep(800); // atrasa quem tenta adivinhar a senha
    return json_(acesso.ok ? { ok: true } : { ok: false, erro: acesso.erro });
  }

  if (!acesso.ok) return json_({ erro: "nao_autorizado" });

  // Antes era possível gravar pela URL (?payload=...). Isso foi removido:
  // gravações só pelo POST, que também exige autenticação.
  if (p.payload) return json_({ erro: "use_post" });

  return json_(obterInventarioFormatado());
}

function doPost(e) {
  const rawData = (e && e.postData && e.postData.contents) ? e.postData.contents : "";
  if (!rawData) return json_({ status: "Vazio" });

  let body;
  try {
    body = JSON.parse(rawData);
  } catch (err) {
    return json_({ status: "Erro", erro: "JSON inválido" });
  }

  const auth = body.autenticacao || {};
  const acesso = verificarAcesso_(auth.usuario, auth.chave);
  if (!acesso.ok) return json_({ erro: "nao_autorizado" });

  return processarComando(body);
}

// =======================================================
// LER DADOS DA PLANILHA PARA O SITE
// =======================================================
function obterInventarioFormatado() {
  const planilha = obterAbaPrincipal();
  const dados = planilha.getDataRange().getValues();
  if (dados.length <= 1) return [];

  const col = mapearColunas_(dados[0]);
  const ler = function (linha, idx) { return idx !== -1 ? texto_(linha[idx]) : ""; };

  const mapaAgrupado = {};
  let contSetor = 1;
  let contMaquina = 1;

  for (let i = 1; i < dados.length; i++) {
    const linha = dados[i];
    if (!linha.some(function (c) { return texto_(c) !== ""; })) continue;

    const hostname = ler(linha, col.host);
    const serie = ler(linha, col.serie);
    if (!hostname && !serie) continue;

    const andar = ler(linha, col.andar) || "Sem Andar";
    const localFinal = ler(linha, col.local) || "Indefinido";
    const setorNome = ler(linha, col.setor) || localFinal;
    const coord = ler(linha, col.coord);
    const patrimonio = ler(linha, col.patrimonio) || "N/A";
    const fabricante = ler(linha, col.fabricante);
    const office = normalizarTexto(ler(linha, col.office)) === "sim" ? 1 : 0;
    const itom = normalizarTexto(ler(linha, col.itom)) === "sim" ? 1 : 0;
    const ip = ler(linha, col.ip);

    const chave = andar.toUpperCase();
    if (!mapaAgrupado[chave]) {
      mapaAgrupado[chave] = { i: contSetor++, s: setorNome, a: andar, c: coord, m: [] };
    }

    mapaAgrupado[chave].m.push([
      contMaquina++,  // 0 id
      hostname,       // 1
      patrimonio,     // 2
      serie,          // 3
      localFinal,     // 4
      office,         // 5
      ip,             // 6
      itom,           // 7
      setorNome,      // 8
      coord,          // 9
      fabricante      // 10
    ]);
  }

  return Object.keys(mapaAgrupado).map(function (k) { return mapaAgrupado[k]; });
}

// =======================================================
// LOCALIZAR A LINHA DE UMA MÁQUINA
// Procura primeiro pela série em TODA a planilha, depois pelo hostname e
// por último pelo patrimônio. (Antes, a primeira linha que batesse em
// qualquer um dos três era usada, o que podia alterar a máquina errada.)
// =======================================================
function localizarLinha_(dados, col, d) {
  const invalido = function (v) { return !v || v === "n/a" || v === "na" || v === "-"; };
  const criterios = [
    { idx: col.serie, valor: normalizarTexto(d.buscaSerie || d.serie) },
    { idx: col.host, valor: normalizarTexto(d.buscaHost || d.hostAntigo || d.hostname) },
    { idx: col.patrimonio, valor: normalizarTexto(d.buscaPat || d.patrimonio) }
  ];

  for (let c = 0; c < criterios.length; c++) {
    const crit = criterios[c];
    if (crit.idx === -1 || invalido(crit.valor)) continue;
    for (let i = 1; i < dados.length; i++) {
      if (normalizarTexto(dados[i][crit.idx]) === crit.valor) return i + 1; // número da linha na planilha
    }
  }
  return -1;
}

// =======================================================
// PROCESSAMENTO DE EDIÇÕES E CRIAÇÕES
// =======================================================
function processarComando(body) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return json_({ status: "Erro", erro: "Planilha ocupada, tente de novo." });

  try {
    const acao = body.acao;
    const d = body.detalhes || {};

    const planilha = obterAbaPrincipal();
    const dados = planilha.getDataRange().getValues();
    if (dados.length < 1) return json_({ status: "Vazia" });

    const col = mapearColunas_(dados[0]);
    const gravar = function (linha, idx, valor) {
      if (idx !== -1 && valor !== undefined && valor !== null) planilha.getRange(linha, idx + 1).setValue(valor);
    };

    let linhaEncontrada = -1;
    let resumo = "";

    if (["EDITAR", "EDITAR_COMPLETO", "SUBSTITUIR", "EXCLUIR"].indexOf(acao) !== -1) {
      linhaEncontrada = localizarLinha_(dados, col, d);
      if (linhaEncontrada === -1) {
        return json_({ status: "Erro", erro: "Máquina não encontrada na planilha." });
      }
    }

    if (acao === "EXCLUIR") {
      resumo = "Excluiu " + texto_(dados[linhaEncontrada - 1][col.host]);
      planilha.deleteRow(linhaEncontrada);
    }
    else if (acao === "EDITAR" || acao === "EDITAR_COMPLETO" || acao === "SUBSTITUIR") {
      const nomeAntigo = col.host !== -1 ? texto_(dados[linhaEncontrada - 1][col.host]) : "";
      const novoNome = d.novoHost || d.hostname;

      gravar(linhaEncontrada, col.host, novoNome);
      gravar(linhaEncontrada, col.serie, d.serie);
      gravar(linhaEncontrada, col.patrimonio, d.patrimonio);
      gravar(linhaEncontrada, col.local, d.local);
      gravar(linhaEncontrada, col.setor, d.setor);
      gravar(linhaEncontrada, col.andar, d.andar);
      gravar(linhaEncontrada, col.coord, d.coordenador);
      gravar(linhaEncontrada, col.ip, d.ip);
      gravar(linhaEncontrada, col.office, d.office);
      gravar(linhaEncontrada, col.itom, d.itom);

      // O fabricante só muda quando a máquina é trocada.
      // (Antes, qualquer edição sobrescrevia Dell/HP com "Outros".)
      if (acao === "SUBSTITUIR") {
        gravar(linhaEncontrada, col.fabricante, detectarFabricante_(novoNome));
        gravar(linhaEncontrada, col.data, new Date());
        resumo = "Substituiu " + nomeAntigo + " por " + texto_(novoNome);
      } else {
        resumo = "Editou " + nomeAntigo + (novoNome && novoNome !== nomeAntigo ? " (agora " + novoNome + ")" : "");
      }
    }
    else if (acao === "ADICIONAR") {
      const totalColunas = Math.max(planilha.getLastColumn(), dados[0].length);
      const novaLinha = new Array(totalColunas).fill("");
      const por = function (idx, valor) { if (idx !== -1) novaLinha[idx] = valor; };

      por(col.data, new Date());
      por(col.setor, d.setor || d.local || "");
      por(col.local, d.local || "");
      por(col.andar, d.andar || "");
      por(col.coord, d.coordenador || "");
      por(col.host, d.hostname || "");
      por(col.serie, d.serie || "");
      por(col.fabricante, detectarFabricante_(d.hostname));
      por(col.patrimonio, d.patrimonio || "N/A");
      por(col.ip, d.ip || "");
      por(col.office, d.office || "Não");
      por(col.itom, d.itom || "Não");

      planilha.appendRow(novaLinha);
      linhaEncontrada = planilha.getLastRow();
      resumo = "Adicionou " + texto_(d.hostname) + " em " + texto_(d.andar) + " / " + texto_(d.local);
    }
    else {
      return json_({ status: "Erro", erro: "Ação desconhecida: " + acao });
    }

    registrarHistorico_(body, resumo);
    SpreadsheetApp.flush();
    return json_({ status: "Sucesso", linha: linhaEncontrada });

  } catch (err) {
    return json_({ status: "Erro", erro: err.toString() });
  } finally {
    lock.releaseLock();
  }
}

// =======================================================
// HISTÓRICO NA PLANILHA
// Toda alteração fica registrada na aba HISTORICO (criada sozinha),
// com quem fez, o quê e quando. Vale para todos os computadores.
// =======================================================
function registrarHistorico_(body, resumo) {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let aba = ss.getSheetByName(NOME_ABA_HISTORICO);
    if (!aba) {
      aba = ss.insertSheet(NOME_ABA_HISTORICO);
      aba.appendRow(["Data", "Usuário", "Ação", "Resumo", "Detalhes"]);
      aba.setFrozenRows(1);
      aba.getRange(1, 1, 1, 5).setFontWeight("bold");
    }
    const usuario = texto_((body.autenticacao && body.autenticacao.usuario) || body.usuario || "desconhecido");
    aba.appendRow([new Date(), usuario, texto_(body.acao), resumo, JSON.stringify(body.detalhes || {})]);
  } catch (err) {
    console.error("Falha ao registrar histórico: " + err);
  }
}
