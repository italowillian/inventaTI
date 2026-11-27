/* =============================================================================
   InventaTI — gestão de ativos hospitalares
   Front-end estático + Google Apps Script/Planilhas como banco de dados.

   Os dados sensíveis (link do Apps Script, usuários) NÃO ficam neste arquivo.
   Eles vêm de config.js, que não vai para o GitHub. Sem config.js o sistema
   abre em modo demonstração, com dados fictícios.
   ============================================================================= */
'use strict';

// -----------------------------------------------------------------------------
// 1. Configuração
// -----------------------------------------------------------------------------
const CFG = Object.assign({
    webhookUrl: '',              // URL /exec do Google Apps Script
    validacaoNoServidor: true,   // true = a senha é conferida no Apps Script
    hashSenhaLegado: '',         // só para o modo antigo (validacaoNoServidor: false)
    usuariosLegado: [],          // só para o modo antigo
    administradores: [],         // podem limpar o histórico local
    intervaloSincronizacaoMin: 0 // 0 = só sincroniza quando pedir
}, window.INVENTATI_CONFIG || {});

const MODO_DEMO = !CFG.webhookUrl;
const CHAVE_SESSAO = 'inventati_sessao';
const CHAVE_HISTORICO = 'inventati_historico';
const LIMITE_HISTORICO = 300;

// -----------------------------------------------------------------------------
// 2. Estado
// -----------------------------------------------------------------------------
let inventario = [];        // [{ id, andar, setor, coordenador, maquinas: [...] }]
let historico = [];
let sessao = null;          // { usuario, chave }
let sincronizando = false;
let maquinaSubstituir = null;
const andaresAbertos = new Set();
const locaisAbertos = new Set();
const graficos = {};
let dadosOfficeLocais = {};

// -----------------------------------------------------------------------------
// 3. Utilitários
// -----------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

const esc = (valor) => String(valor ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const icone = (nome, extra = '') => `<svg class="ic ${extra}" aria-hidden="true"><use href="#i-${nome}"/></svg>`;

async function sha256(texto) {
    const dados = new TextEncoder().encode(texto);
    const hash = await crypto.subtle.digest('SHA-256', dados);
    return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function formatarUsuario(nome) {
    return nome.trim().toLowerCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/\s+/g, '.');
}

function nomeExibicao(usuario) {
    return (usuario || '').split('.').filter(Boolean)
        .map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
}

function iniciais(usuario) {
    const partes = (usuario || '?').split('.').filter(Boolean);
    return ((partes[0]?.[0] || '?') + (partes[1]?.[0] || '')).toUpperCase();
}

function agora() {
    return new Date().toLocaleString('pt-BR');
}

/** Patrimônio vazio, "N/A", "-"... conta como não informado. */
const semValor = (v) => ['', 'n/a', 'na', '-', '0', 'sem patrimonio', 'sem patrimônio'].includes(String(v ?? '').trim().toLowerCase());

/**
 * No hospital o patrimônio vem no final do hostname:
 * DHGP12A23461411 -> 23461411. Pega a última sequência de 5 ou mais dígitos.
 */
function patrimonioDoHostname(nome) {
    const achado = String(nome || '').trim().match(/(\d{5,})$/);
    return achado ? achado[1] : '';
}

/** Patrimônio para exibir: o da planilha ou, se não houver, o extraído do hostname. */
function patrimonioDe(m) {
    if (!semValor(m.patrimonio)) return { valor: m.patrimonio, doHost: false };
    const doHost = patrimonioDoHostname(m.nome);
    return doHost ? { valor: doHost, doHost: true } : { valor: 'N/A', doHost: false };
}

/** Aceita IP válido ou um status em texto da planilha (ex.: "Offline", "DHCP"). */
function ipOuStatus(valor) {
    return !valor || ipValido(valor) || !/\d/.test(valor);
}

const simNao = (v) => (v === 1 || v === true || String(v).trim().toLowerCase() === 'sim') ? 'Sim' : 'Não';

function pesoAndar(andar) {
    if (!andar) return -999;
    const a = andar.toLowerCase().trim();
    if (a.includes('subsolo')) return -20;
    if (a.includes('térreo') || a.includes('terreo')) return -10;
    if (a.includes('mezanino')) return -2;
    const n = a.match(/(\d+)/);
    return n ? parseInt(n[1], 10) : -999;
}

function aviso(mensagem, tipo = 'ok') {
    const caixa = document.createElement('div');
    caixa.className = `aviso ${tipo === 'erro' ? 'erro' : ''}`;
    caixa.innerHTML = `${icone(tipo === 'erro' ? 'alerta' : 'ok')}<span>${esc(mensagem)}</span>`;
    $('avisos').appendChild(caixa);
    setTimeout(() => caixa.classList.add('saindo'), 3200);
    setTimeout(() => caixa.remove(), 3500);
}

function confirmar(titulo, texto, rotuloBotao = 'Confirmar') {
    return new Promise((resolve) => {
        $('confirmar-titulo').textContent = titulo;
        $('confirmar-texto').textContent = texto;
        $('confirmar-sim').textContent = rotuloBotao;
        abrirModal('modal-confirmar');
        const fim = (resposta) => {
            fecharModal('modal-confirmar');
            $('confirmar-sim').onclick = null;
            $('confirmar-nao').onclick = null;
            resolve(resposta);
        };
        $('confirmar-sim').onclick = () => fim(true);
        $('confirmar-nao').onclick = () => fim(false);
        $('confirmar-nao').focus();
    });
}

function todasMaquinas() {
    const lista = [];
    inventario.forEach((s) => (s.maquinas || []).forEach((m) => lista.push({ setor: s, m })));
    return lista;
}

function acharMaquina(id) {
    for (const s of inventario) {
        const idx = (s.maquinas || []).findIndex((m) => String(m.id) === String(id));
        if (idx !== -1) return { setor: s, idx, m: s.maquinas[idx] };
    }
    return null;
}

function limparAndaresVazios() {
    inventario = inventario.filter((s) => s.maquinas && s.maquinas.length > 0);
}

function novoId() {
    return Date.now() + Math.floor(Math.random() * 1000);
}

// -----------------------------------------------------------------------------
// 4. Comunicação com a planilha (Google Apps Script)
// -----------------------------------------------------------------------------
function normalizarDados(dados) {
    if (!Array.isArray(dados)) return [];
    let seq = 0;
    return dados.map((s) => ({
        id: s.i ?? s.id ?? `andar-${seq++}`,
        setor: s.s || s.setor || '',
        andar: s.a || s.andar || 'Sem andar',
        coordenador: s.c || s.coordenador || 'Não informado',
        maquinas: (s.m || s.maquinas || []).map((m) => {
            if (Array.isArray(m)) {
                return {
                    id: m[0] ?? `maq-${seq++}`,
                    nome: m[1] || 'Sem nome',
                    patrimonio: m[2] || 'N/A',
                    serie: m[3] || 'N/A',
                    local: m[4] || 'Indefinido',
                    office: simNao(m[5]),
                    ip: m[6] || '',
                    itom: simNao(m[7]),
                    setor: m[8] || s.s || s.setor || '',
                    coordenador: m[9] || s.c || s.coordenador || '',
                    fabricante: m[10] || ''
                };
            }
            return {
                id: m.i ?? m.id ?? `maq-${seq++}`,
                nome: m.n || m.nome || 'Sem nome',
                patrimonio: m.p || m.patrimonio || 'N/A',
                serie: m.sr || m.serie || 'N/A',
                local: m.l || m.local || s.s || 'Indefinido',
                office: simNao(m.o ?? m.office),
                ip: m.ip || m.ip_rede || '',
                itom: simNao(m.itom ?? m.it),
                setor: m.setor || s.s || s.setor || '',
                coordenador: m.coordenador || s.c || s.coordenador || '',
                fabricante: m.fabricante || m.fab || ''
            };
        })
    }));
}

function urlComParametros(params) {
    const url = new URL(CFG.webhookUrl);
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
    return url.toString();
}

async function buscarDados({ silencioso = false } = {}) {
    if (sincronizando) return;
    sincronizando = true;
    $('btn-sincronizar').classList.add('girando');
    $('btn-sincronizar').disabled = true;
    $('status-sync').textContent = 'Sincronizando…';

    try {
        if (MODO_DEMO) {
            if (!inventario.length) inventario = gerarDadosDemo();
        } else {
            const params = { t: Date.now() };
            if (sessao) { params.usuario = sessao.usuario; params.chave = sessao.chave; }
            const resposta = await fetch(urlComParametros(params));
            if (!resposta.ok) throw new Error(`HTTP ${resposta.status}`);
            const dados = await resposta.json();

            if (dados && dados.erro) {
                aviso('Sessão expirada ou senha alterada. Entre novamente.', 'erro');
                encerrarSessao();
                return;
            }
            if (!Array.isArray(dados)) throw new Error('Formato inesperado');
            inventario = normalizarDados(dados);
        }

        limparAndaresVazios();
        atualizarTudo();
        const total = todasMaquinas().length;
        $('status-sync').textContent = `Atualizado às ${new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
        if (!silencioso) aviso(`${total} equipamentos sincronizados.`);
    } catch (erro) {
        console.error('Erro ao buscar dados:', erro);
        $('status-sync').textContent = 'Falha ao sincronizar';
        aviso('Não foi possível ler a planilha. Verifique a internet e a implantação do Apps Script.', 'erro');
    } finally {
        sincronizando = false;
        $('btn-sincronizar').classList.remove('girando');
        $('btn-sincronizar').disabled = false;
    }
}

/**
 * Envia uma alteração para a planilha.
 * O Apps Script não devolve CORS no POST, por isso usamos no-cors e,
 * logo depois, relemos a planilha para confirmar que a gravação aconteceu.
 */
async function enviarParaPlanilha(acao, detalhes) {
    if (MODO_DEMO) return true;
    try {
        await fetch(CFG.webhookUrl, {
            method: 'POST',
            mode: 'no-cors',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({
                data: agora(),
                usuario: sessao?.usuario || 'desconhecido',
                acao,
                detalhes,
                autenticacao: sessao ? { usuario: sessao.usuario, chave: sessao.chave } : null
            })
        });
        clearTimeout(enviarParaPlanilha.timer);
        enviarParaPlanilha.timer = setTimeout(() => buscarDados({ silencioso: true }), 1800);
        return true;
    } catch (erro) {
        console.error('Falha ao enviar para a planilha:', erro);
        aviso('Sem conexão: a alteração não chegou à planilha.', 'erro');
        return false;
    }
}

// -----------------------------------------------------------------------------
// 5. Login e sessão
// -----------------------------------------------------------------------------
function lerSessao() {
    try {
        const bruto = localStorage.getItem(CHAVE_SESSAO) || sessionStorage.getItem(CHAVE_SESSAO);
        const s = bruto ? JSON.parse(bruto) : null;
        return s && s.usuario ? s : null;
    } catch { return null; }
}

function salvarSessao(s, lembrar) {
    const texto = JSON.stringify(s);
    (lembrar ? localStorage : sessionStorage).setItem(CHAVE_SESSAO, texto);
}

function mostrarErroLogin(texto) {
    const el = $('login-erro');
    el.textContent = texto;
    el.hidden = false;
}

async function entrar(evento) {
    evento.preventDefault();
    const nome = $('login-nome').value.trim();
    const senha = $('login-senha').value;
    $('login-erro').hidden = true;

    if (!nome || !senha) return mostrarErroLogin('Preencha o nome e a senha.');
    if (/\d/.test(nome)) return mostrarErroLogin('O nome não pode ter números. Use nome e sobrenome.');

    const usuario = formatarUsuario(nome);
    const botao = $('btn-entrar');
    botao.disabled = true;
    botao.textContent = 'Verificando…';

    try {
        const chave = await sha256(senha.trim());
        let liberado = false;

        if (MODO_DEMO) {
            liberado = true;
        } else if (CFG.validacaoNoServidor) {
            const resposta = await fetch(urlComParametros({ acao: 'login', usuario, chave, t: Date.now() }));
            const retorno = await resposta.json().catch(() => ({}));
            liberado = retorno && retorno.ok === true;
            if (!liberado) {
                mostrarErroLogin(retorno?.erro === 'usuario' ? 'Este usuário não está autorizado.' : 'Nome ou senha incorretos.');
            }
        } else {
            const usuarios = (CFG.usuariosLegado || []).map(formatarUsuario);
            if (!usuarios.includes(usuario)) mostrarErroLogin('Este usuário não está autorizado.');
            else if (chave !== CFG.hashSenhaLegado) mostrarErroLogin('Senha incorreta.');
            else liberado = true;
        }

        if (!liberado) {
            $('login-senha').value = '';
            $('login-senha').focus();
            return;
        }

        sessao = { usuario, chave };
        salvarSessao(sessao, $('login-lembrar').checked);
        registrarHistorico('Acesso', 'Entrou no sistema.');
        iniciarApp();
    } catch (erro) {
        console.error(erro);
        mostrarErroLogin('Não foi possível conectar. Verifique a internet e tente de novo.');
    } finally {
        botao.disabled = false;
        botao.textContent = 'Entrar no sistema';
    }
}

function encerrarSessao() {
    localStorage.removeItem(CHAVE_SESSAO);
    sessionStorage.removeItem(CHAVE_SESSAO);
    sessao = null;
    inventario = [];
    $('login-senha').value = '';
    $('tela-login').hidden = false;
}

async function sair() {
    if (!await confirmar('Sair do sistema', 'Você vai precisar da senha para entrar de novo.', 'Sair')) return;
    registrarHistorico('Saída', 'Saiu do sistema.');
    encerrarSessao();
}

function iniciarApp() {
    $('tela-login').hidden = true;
    $('nome-usuario').textContent = nomeExibicao(sessao.usuario);
    $('avatar-usuario').textContent = iniciais(sessao.usuario);
    $('faixa-demo').hidden = !MODO_DEMO;
    $('btn-limpar-historico').hidden = !ehAdmin();
    buscarDados();
}

const ehAdmin = () => MODO_DEMO || (CFG.administradores || []).map(formatarUsuario).includes(sessao?.usuario);

// -----------------------------------------------------------------------------
// 6. Histórico (fica neste navegador)
// -----------------------------------------------------------------------------
function carregarHistorico() {
    try { historico = JSON.parse(localStorage.getItem(CHAVE_HISTORICO) || '[]'); }
    catch { historico = []; }
}

function registrarHistorico(acao, detalhes) {
    historico.unshift({ data: agora(), usuario: sessao?.usuario || '—', acao, detalhes });
    historico = historico.slice(0, LIMITE_HISTORICO);
    try { localStorage.setItem(CHAVE_HISTORICO, JSON.stringify(historico)); } catch { /* armazenamento cheio */ }
    if ($('aba-historico').classList.contains('ativa')) renderizarHistorico();
}

function renderizarHistorico() {
    const corpo = $('lista-historico');
    if (!historico.length) {
        corpo.innerHTML = `<tr><td colspan="4"><div class="vazio">${icone('historico')}<strong>Nenhuma alteração registrada</strong>As ações feitas neste navegador aparecem aqui.</div></td></tr>`;
        return;
    }
    const tipo = (acao) => {
        if (/cria|adicion/i.test(acao)) return ['criar', 'mais'];
        if (/exclu|remov/i.test(acao)) return ['excluir', 'lixeira'];
        if (/substitu/i.test(acao)) return ['trocar', 'trocar'];
        if (/edi/i.test(acao)) return ['editar', 'editar'];
        return ['', 'usuario'];
    };
    corpo.innerHTML = historico.map((h) => {
        const [classe, ic] = tipo(h.acao);
        return `<tr>
            <td class="mono">${esc(h.data)}</td>
            <td>${esc(nomeExibicao(h.usuario))}</td>
            <td><span class="selo-acao ${classe}">${icone(ic)} ${esc(h.acao)}</span></td>
            <td>${esc(h.detalhes)}</td>
        </tr>`;
    }).join('');
}

async function limparHistorico() {
    if (!ehAdmin()) return aviso('Apenas administradores podem limpar o histórico.', 'erro');
    if (!await confirmar('Limpar histórico', 'Todo o histórico deste navegador será apagado. A planilha não é afetada.', 'Limpar')) return;
    historico = [];
    localStorage.removeItem(CHAVE_HISTORICO);
    registrarHistorico('Limpeza de histórico', 'Histórico local apagado pelo administrador.');
    aviso('Histórico limpo.');
}

// -----------------------------------------------------------------------------
// 7. Navegação
// -----------------------------------------------------------------------------
const TITULOS = {
    painel: ['Painel operacional', 'Visão geral do inventário'],
    maquinas: ['Máquinas', 'Equipamentos agrupados por andar e local'],
    historico: ['Histórico', 'Alterações feitas neste navegador']
};

function mudarAba(aba) {
    document.querySelectorAll('.aba').forEach((el) => el.classList.toggle('ativa', el.id === `aba-${aba}`));
    document.querySelectorAll('.nav-item').forEach((el) => el.classList.toggle('ativo', el.dataset.aba === aba));
    $('titulo-pagina').textContent = TITULOS[aba][0];
    $('subtitulo-pagina').textContent = TITULOS[aba][1];
    document.body.classList.remove('menu-aberto');
    if (aba === 'historico') renderizarHistorico();
    if (aba === 'painel') Object.values(graficos).forEach((g) => g?.resize?.());
}

function abrirModal(id) {
    const modal = $(id);
    modal.hidden = false;
    setTimeout(() => modal.querySelector('input:not([type=hidden]), select, button[data-fechar]')?.focus(), 30);
}

function fecharModal(id) {
    $(id).hidden = true;
}

// -----------------------------------------------------------------------------
// 8. Painel e gráficos
// -----------------------------------------------------------------------------
function classificarFabricante(m) {
    const fab = (m.fabricante || '').toLowerCase();
    const host = (m.nome || '').toLowerCase();
    if (fab.includes('lenovo') || host.includes('lenovo') || host.startsWith('dhg')) return 'Lenovo';
    if (fab.includes('daten') || host.includes('daten')) return 'Daten';
    if (fab.includes('dell') || host.includes('dell')) return 'Dell';
    if (fab.includes('hp') || /(^|[-_])hp([-_]|$)/.test(host)) return 'HP';
    return 'Outros';
}

function atualizarPainel() {
    const porAndar = {};
    const fabricantes = { Lenovo: 0, Daten: 0, Dell: 0, HP: 0, Outros: 0 };
    let comOffice = 0;
    const officeLocais = {};
    const locais = new Set();

    inventario.forEach((s) => {
        porAndar[s.andar] = (porAndar[s.andar] || 0) + s.maquinas.length;
        s.maquinas.forEach((m) => {
            const local = m.local || 'Geral';
            locais.add(local);
            officeLocais[local] = officeLocais[local] || { com: 0, sem: 0 };
            fabricantes[classificarFabricante(m)]++;
            if (m.office === 'Sim') { comOffice++; officeLocais[local].com++; }
            else officeLocais[local].sem++;
        });
    });

    const total = todasMaquinas().length;
    $('kpi-maquinas').textContent = total.toLocaleString('pt-BR');
    $('kpi-locais').textContent = locais.size;
    $('kpi-andares').textContent = Object.keys(porAndar).length;
    $('kpi-office').textContent = total ? `${Math.round((comOffice / total) * 100)}%` : '0%';

    const andaresOrdenados = Object.keys(porAndar).sort((a, b) => pesoAndar(b) - pesoAndar(a));
    const fabAtivos = Object.keys(fabricantes).filter((k) => fabricantes[k] > 0);
    dadosOfficeLocais = officeLocais;

    desenharBarras('grafico-andares', andaresOrdenados, [{ label: 'Equipamentos', data: andaresOrdenados.map((a) => porAndar[a]), backgroundColor: '#10b981', borderRadius: 6 }]);
    desenharRosca('grafico-fabricantes', fabAtivos, fabAtivos.map((k) => fabricantes[k]), ['#10b981', '#84cc16', '#2563eb', '#7c3aed', '#94a3b8']);
    desenharRosca('grafico-office', ['Com Office', 'Sem Office'], [comOffice, total - comOffice], ['#10b981', '#e2e8f0']);
    atualizarGraficoOfficeLocais();
}

function atualizarGraficoOfficeLocais() {
    const filtro = $('filtro-office').value;
    let nomes = Object.keys(dadosOfficeLocais).sort((a, b) => dadosOfficeLocais[b].com - dadosOfficeLocais[a].com || a.localeCompare(b));
    if (filtro === 'top10') nomes = nomes.slice(0, 10);
    desenharBarras('grafico-office-locais', nomes, [
        { label: 'Com Office', data: nomes.map((n) => dadosOfficeLocais[n].com), backgroundColor: '#10b981', borderRadius: 4 },
        { label: 'Sem Office', data: nomes.map((n) => dadosOfficeLocais[n].sem), backgroundColor: '#cbd5e1', borderRadius: 4 }
    ], { empilhado: true, horizontal: true });
}

function areaDoGrafico(id) {
    return $(id).parentElement;
}

function semDados(id) {
    graficos[id]?.destroy?.();
    delete graficos[id];
    const area = areaDoGrafico(id);
    area.querySelector('.sem-grafico, .barras-simples')?.remove();
    $(id).hidden = true;
    area.insertAdjacentHTML('beforeend', '<div class="sem-grafico">Sem dados para exibir.</div>');
}

/** Se o Chart.js não carregar (rede bloqueada), desenha barras em HTML. */
function graficoReserva(id, rotulos, valores) {
    const area = areaDoGrafico(id);
    area.querySelector('.sem-grafico, .barras-simples')?.remove();
    $(id).hidden = true;
    const max = Math.max(1, ...valores);
    area.insertAdjacentHTML('beforeend', `<div class="barras-simples">${rotulos.map((r, i) => `
        <div class="barra-linha"><span title="${esc(r)}">${esc(r)}</span>
        <span class="barra-trilho"><span class="barra-cheia" style="width:${(valores[i] / max) * 100}%"></span></span>
        <b>${valores[i]}</b></div>`).join('')}</div>`);
}

function prepararCanvas(id, rotulos, valores) {
    if (!rotulos.length) { semDados(id); return false; }
    if (typeof Chart === 'undefined') { graficoReserva(id, rotulos, valores); return false; }
    areaDoGrafico(id).querySelector('.sem-grafico, .barras-simples')?.remove();
    $(id).hidden = false;
    return true;
}

const fonteGrafico = { family: 'Inter, system-ui, sans-serif', size: 12 };

function desenharBarras(id, rotulos, series, { empilhado = false, horizontal = false } = {}) {
    if (!prepararCanvas(id, rotulos, series[0]?.data || [])) return;
    const config = {
        type: 'bar',
        data: { labels: rotulos, datasets: series },
        options: {
            indexAxis: horizontal ? 'y' : 'x',
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: series.length > 1, position: 'bottom', labels: { font: fonteGrafico, boxWidth: 12 } },
                tooltip: { titleFont: fonteGrafico, bodyFont: fonteGrafico }
            },
            scales: {
                x: { stacked: empilhado, grid: { display: horizontal }, ticks: { font: fonteGrafico, precision: 0 } },
                y: { stacked: empilhado, grid: { display: !horizontal }, ticks: { font: fonteGrafico, precision: 0 }, beginAtZero: true }
            }
        }
    };
    if (graficos[id]) {
        graficos[id].data = config.data;
        graficos[id].options = config.options;
        graficos[id].update();
    } else {
        graficos[id] = new Chart($(id), config);
    }
}

function desenharRosca(id, rotulos, valores, cores) {
    if (!prepararCanvas(id, rotulos, valores)) return;
    const config = {
        type: 'doughnut',
        data: { labels: rotulos, datasets: [{ data: valores, backgroundColor: cores, borderWidth: 2, borderColor: '#fff' }] },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            cutout: '62%',
            plugins: {
                legend: { position: 'bottom', labels: { font: fonteGrafico, boxWidth: 12, padding: 14 } },
                tooltip: {
                    callbacks: {
                        label: (ctx) => {
                            const soma = ctx.dataset.data.reduce((a, b) => a + b, 0) || 1;
                            return ` ${ctx.label}: ${ctx.parsed} (${Math.round((ctx.parsed / soma) * 100)}%)`;
                        }
                    }
                }
            }
        }
    };
    if (graficos[id]) {
        graficos[id].data = config.data;
        graficos[id].update();
    } else {
        graficos[id] = new Chart($(id), config);
    }
}

// -----------------------------------------------------------------------------
// 9. Lista de máquinas
// -----------------------------------------------------------------------------
function preencherFiltros() {
    const andares = [...new Set(inventario.map((s) => s.andar))].sort((a, b) => pesoAndar(b) - pesoAndar(a));
    const locais = [...new Set(todasMaquinas().map(({ m }) => m.local))].sort((a, b) => a.localeCompare(b, 'pt-BR'));

    const preencher = (sel, rotuloTodos, itens) => {
        const atual = sel.value;
        sel.innerHTML = `<option value="todos">${rotuloTodos}</option>` + itens.map((i) => `<option value="${esc(i)}">${esc(i)}</option>`).join('');
        sel.value = itens.includes(atual) ? atual : 'todos';
    };
    preencher($('filtro-andar'), 'Todos os andares', andares);
    preencher($('filtro-local'), 'Todos os locais', locais);

    $('sugestoes-andares').innerHTML = andares.map((a) => `<option value="${esc(a)}">`).join('');
    $('sugestoes-locais').innerHTML = locais.map((l) => `<option value="${esc(l)}">`).join('');
}

function combinaBusca(m, setor, termo) {
    if (!termo) return true;
    return [m.nome, patrimonioDe(m).valor, m.serie, m.ip, m.local, m.coordenador, setor.andar]
        .some((v) => String(v || '').toLowerCase().includes(termo));
}

function renderizarMaquinas() {
    const termo = $('busca-maquina').value.toLowerCase().trim();
    const fAndar = $('filtro-andar').value;
    const fLocal = $('filtro-local').value;
    const filtrando = Boolean(termo) || fAndar !== 'todos' || fLocal !== 'todos';
    const lista = $('lista-andares');

    // Junta setores do mesmo andar
    const grupos = {};
    inventario.forEach((s) => {
        if (fAndar !== 'todos' && s.andar !== fAndar) return;
        s.maquinas.forEach((m) => {
            if (fLocal !== 'todos' && m.local !== fLocal) return;
            if (!combinaBusca(m, s, termo)) return;
            grupos[s.andar] = grupos[s.andar] || {};
            (grupos[s.andar][m.local] = grupos[s.andar][m.local] || []).push(m);
        });
    });

    const andares = Object.keys(grupos).sort((a, b) => pesoAndar(b) - pesoAndar(a));
    const totalVisivel = andares.reduce((t, a) => t + Object.values(grupos[a]).reduce((x, l) => x + l.length, 0), 0);
    $('resultado-busca').textContent = filtrando
        ? `${totalVisivel} ${totalVisivel === 1 ? 'equipamento encontrado' : 'equipamentos encontrados'}`
        : `${totalVisivel} equipamentos em ${andares.length} ${andares.length === 1 ? 'andar' : 'andares'}`;

    if (!andares.length) {
        lista.innerHTML = `<div class="cartao vazio">${icone('busca')}<strong>${inventario.length ? 'Nada encontrado' : 'Nenhum equipamento cadastrado'}</strong>${inventario.length ? 'Tente outro termo ou limpe os filtros.' : 'Clique em “Nova máquina” para começar.'}</div>`;
        return;
    }

    lista.innerHTML = andares.map((andar) => {
        const locais = Object.keys(grupos[andar]).sort((a, b) => a.localeCompare(b, 'pt-BR'));
        const qtd = locais.reduce((t, l) => t + grupos[andar][l].length, 0);
        const aberto = filtrando || andaresAbertos.has(andar);
        return `
        <section class="andar ${aberto ? '' : 'fechado'}">
            <div class="andar-cabeca" data-acao="alternar-andar" data-andar="${esc(andar)}" role="button" tabindex="0" aria-expanded="${aberto}">
                ${icone('seta', 'seta')}
                <h3>${icone('predio')} ${esc(andar)}</h3>
                <span class="contador">${qtd} ${qtd === 1 ? 'máquina' : 'máquinas'}</span>
                <button class="btn-icone perigo" data-acao="excluir-andar" data-andar="${esc(andar)}" title="Excluir andar inteiro" aria-label="Excluir andar ${esc(andar)}">${icone('lixeira')}</button>
            </div>
            <div class="andar-corpo">
                ${locais.map((local) => renderizarLocal(andar, local, grupos[andar][local], filtrando)).join('')}
            </div>
        </section>`;
    }).join('');
}

function renderizarLocal(andar, local, maquinas, filtrando) {
    const chave = `${andar}::${local}`;
    const aberto = filtrando || locaisAbertos.has(chave);
    const coord = maquinas.find((m) => m.coordenador)?.coordenador || '';
    maquinas.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR', { numeric: true }));
    return `
    <div class="local ${aberto ? '' : 'fechado'}">
        <div class="local-cabeca" data-acao="alternar-local" data-chave="${esc(chave)}" role="button" tabindex="0" aria-expanded="${aberto}">
            ${icone('seta', 'seta')}
            <h4>${icone('local')} ${esc(local)} ${coord ? `<small>· ${esc(coord)}</small>` : ''}</h4>
            <span class="contador">${maquinas.length}</span>
        </div>
        <div class="tabela-rolagem">
            <table class="tabela">
                <thead><tr>
                    <th>Hostname</th><th class="ocultar-celular">Patrimônio</th><th class="ocultar-celular">Série</th>
                    <th>IP</th><th>Office</th><th class="ocultar-celular">Itom</th><th></th>
                </tr></thead>
                <tbody>
                ${maquinas.map((m) => `
                    <tr>
                        <td class="host">${esc(m.nome)}</td>
                        ${celulaPatrimonio(m)}
                        <td class="mono ocultar-celular">${esc(m.serie)}</td>
                        <td>${celulaIp(m.ip)}</td>
                        <td><span class="selo ${m.office === 'Sim' ? 'sim' : 'nao'}">${m.office}</span></td>
                        <td class="ocultar-celular"><span class="selo ${m.itom === 'Sim' ? 'sim' : 'nao'}">${m.itom}</span></td>
                        <td><div class="acoes">
                            <button class="btn-icone" data-acao="editar" data-id="${esc(m.id)}" title="Editar" aria-label="Editar ${esc(m.nome)}">${icone('editar')}</button>
                            <button class="btn-icone perigo" data-acao="excluir" data-id="${esc(m.id)}" title="Excluir" aria-label="Excluir ${esc(m.nome)}">${icone('lixeira')}</button>
                        </div></td>
                    </tr>`).join('')}
                </tbody>
            </table>
        </div>
    </div>`;
}

function celulaPatrimonio(m) {
    const p = patrimonioDe(m);
    return p.doHost
        ? `<td class="mono ocultar-celular"><span class="patrimonio-host" title="Extraído do hostname (a planilha está sem patrimônio)">${esc(p.valor)}</span></td>`
        : `<td class="mono ocultar-celular">${esc(p.valor)}</td>`;
}

function celulaIp(ip) {
    if (!ip) return '<span class="nota">—</span>';
    if (!ipValido(ip)) return `<span class="selo nao">${esc(ip)}</span>`;
    return `<button class="ip-copiar" data-acao="copiar-ip" data-ip="${esc(ip)}" title="Copiar IP">${esc(ip)} ${icone('copiar')}</button>`;
}

function atualizarTudo() {
    limparAndaresVazios();
    atualizarPainel();
    preencherFiltros();
    renderizarMaquinas();
}

async function copiarIp(botao) {
    const ip = botao.dataset.ip;
    try {
        await navigator.clipboard.writeText(ip);
    } catch {
        const campo = document.createElement('textarea');
        campo.value = ip;
        document.body.appendChild(campo);
        campo.select();
        document.execCommand('copy');
        campo.remove();
    }
    botao.classList.add('copiado');
    aviso(`IP ${ip} copiado.`);
    setTimeout(() => botao.classList.remove('copiado'), 1500);
}

// -----------------------------------------------------------------------------
// 10. Nova máquina
// -----------------------------------------------------------------------------
function valor(id) { return $(id).value.trim(); }

function ipValido(ip) {
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every((n) => Number(n) <= 255);
}

function hostDuplicado(nome, ignorarId = null) {
    return todasMaquinas().some(({ m }) => m.nome.toLowerCase() === nome.toLowerCase() && String(m.id) !== String(ignorarId));
}

function abrirNova() {
    $('form-nova').reset();
    abrirModal('modal-nova');
}

function inserirNoAndar(andar, maquina, coordenador) {
    let destino = inventario.find((s) => s.andar.toLowerCase() === andar.toLowerCase());
    if (!destino) {
        destino = { id: novoId(), setor: maquina.local, andar, coordenador, maquinas: [] };
        inventario.push(destino);
    }
    destino.maquinas.push(maquina);
}

async function salvarNova(evento) {
    evento.preventDefault();
    const m = {
        id: novoId(),
        nome: valor('nova-hostname'),
        patrimonio: valor('nova-patrimonio') || 'N/A',
        serie: valor('nova-serie'),
        local: valor('nova-local'),
        ip: valor('nova-ip'),
        coordenador: valor('nova-coordenador'),
        office: $('nova-office').value,
        itom: $('nova-itom').value,
        fabricante: ''
    };
    m.setor = m.local;
    const andar = valor('nova-andar');

    if (!ipOuStatus(m.ip)) return aviso('IP inválido. Use o formato 192.168.0.10 ou escreva Offline.', 'erro');
    if (hostDuplicado(m.nome) && !await confirmar('Hostname repetido', `Já existe uma máquina chamada ${m.nome}. Cadastrar mesmo assim?`, 'Cadastrar')) return;

    inserirNoAndar(andar, m, m.coordenador);
    registrarHistorico('Criação de ativo', `${m.nome} (patrimônio ${patrimonioDe(m).valor}) adicionada em ${andar} / ${m.local}.`);
    await enviarParaPlanilha('ADICIONAR', {
        hostname: m.nome, patrimonio: m.patrimonio, serie: m.serie, ip: m.ip,
        andar, local: m.local, setor: m.local, coordenador: m.coordenador,
        office: m.office, itom: m.itom
    });
    fecharModal('modal-nova');
    andaresAbertos.add(andar);
    atualizarTudo();
    aviso(`${m.nome} cadastrada.`);
}

// -----------------------------------------------------------------------------
// 11. Substituir equipamento
// -----------------------------------------------------------------------------
function abrirSubstituir() {
    maquinaSubstituir = null;
    $('busca-substituir').value = '';
    $('sugestoes-substituir').innerHTML = '';
    $('form-substituir').reset();
    $('form-substituir').hidden = true;
    abrirModal('modal-substituir');
}

function buscarParaSubstituir() {
    const termo = $('busca-substituir').value.toLowerCase().trim();
    const caixa = $('sugestoes-substituir');
    if (!termo) { caixa.innerHTML = ''; return; }
    const achados = todasMaquinas()
        .filter(({ m }) => [m.nome, patrimonioDe(m).valor, m.serie, m.ip].some((v) => String(v || '').toLowerCase().includes(termo)))
        .slice(0, 30);
    caixa.innerHTML = achados.length
        ? achados.map(({ setor, m }) => `<button type="button" class="sugestao" data-id="${esc(m.id)}" role="option"><strong>${esc(m.nome)}</strong><span>${esc(setor.andar)} · ${esc(m.local)} · ${esc(m.ip || 'sem IP')}</span></button>`).join('')
        : '<div class="sugestao nota">Nenhuma máquina encontrada.</div>';
}

function selecionarParaSubstituir(id) {
    const achado = acharMaquina(id);
    if (!achado) return;
    maquinaSubstituir = achado.m;
    $('busca-substituir').value = achado.m.nome;
    $('sugestoes-substituir').innerHTML = '';
    $('maquina-selecionada').textContent = `${achado.m.nome} — ${achado.setor.andar} / ${achado.m.local}`;
    $('form-substituir').reset();
    $('sub-office').value = achado.m.office;
    $('sub-itom').value = achado.m.itom;
    $('form-substituir').hidden = false;
    $('sub-hostname').focus();
}

async function salvarSubstituicao(evento) {
    evento.preventDefault();
    const m = maquinaSubstituir;
    if (!m) return;
    const novo = {
        nome: valor('sub-hostname'),
        ip: valor('sub-ip'),
        serie: valor('sub-serie'),
        patrimonio: valor('sub-patrimonio') || 'N/A',
        office: $('sub-office').value,
        itom: $('sub-itom').value
    };
    if (!ipOuStatus(novo.ip)) return aviso('IP inválido. Use o formato 192.168.0.10 ou escreva Offline.', 'erro');

    const antigo = { nome: m.nome, patrimonio: m.patrimonio, serie: m.serie };
    Object.assign(m, novo, { fabricante: '' });

    registrarHistorico('Substituição', `${antigo.nome} trocada por ${novo.nome} (série ${novo.serie}).`);
    await enviarParaPlanilha('SUBSTITUIR', {
        buscaHost: antigo.nome, buscaPat: antigo.patrimonio, buscaSerie: antigo.serie,
        hostAntigo: antigo.nome, novoHost: novo.nome,
        patrimonio: novo.patrimonio, serie: novo.serie, ip: novo.ip,
        office: novo.office, itom: novo.itom,
        local: m.local, setor: m.setor, coordenador: m.coordenador
    });
    fecharModal('modal-substituir');
    atualizarTudo();
    aviso(`${antigo.nome} substituída por ${novo.nome}.`);
}

// -----------------------------------------------------------------------------
// 12. Editar e excluir
// -----------------------------------------------------------------------------
function abrirEditar(id) {
    const achado = acharMaquina(id);
    if (!achado) return aviso('Equipamento não encontrado. Sincronize e tente de novo.', 'erro');
    const { setor, m } = achado;
    $('editar-id').value = m.id;
    $('editar-hostname').value = m.nome;
    $('editar-patrimonio').value = semValor(m.patrimonio) ? '' : m.patrimonio;
    const doHost = patrimonioDoHostname(m.nome);
    $('editar-patrimonio').placeholder = doHost ? `Pelo hostname: ${doHost}` : 'Não informado';
    $('editar-serie').value = m.serie;
    $('editar-andar').value = setor.andar;
    $('editar-local').value = m.local;
    $('editar-ip').value = m.ip;
    $('editar-coordenador').value = m.coordenador || setor.coordenador || '';
    $('editar-office').value = m.office;
    $('editar-itom').value = m.itom;
    abrirModal('modal-editar');
}

async function salvarEdicao(evento) {
    evento.preventDefault();
    const achado = acharMaquina($('editar-id').value);
    if (!achado) return aviso('Equipamento não encontrado.', 'erro');
    const { setor, idx, m } = achado;

    const ip = valor('editar-ip');
    if (!ipOuStatus(ip)) return aviso('IP inválido. Use o formato 192.168.0.10 ou escreva Offline.', 'erro');

    const antigo = { nome: m.nome, patrimonio: m.patrimonio, serie: m.serie };
    const andar = valor('editar-andar');
    const editada = {
        ...m,
        nome: valor('editar-hostname'),
        patrimonio: valor('editar-patrimonio') || 'N/A',
        serie: valor('editar-serie'),
        local: valor('editar-local'),
        ip,
        coordenador: valor('editar-coordenador'),
        office: $('editar-office').value,
        itom: $('editar-itom').value
    };
    editada.setor = m.setor || editada.local;

    if (setor.andar.toLowerCase() !== andar.toLowerCase()) {
        setor.maquinas.splice(idx, 1);
        inserirNoAndar(andar, editada, editada.coordenador);
    } else {
        setor.maquinas[idx] = editada;
    }

    registrarHistorico('Edição', `${editada.nome} atualizada (${andar} / ${editada.local}).`);
    await enviarParaPlanilha('EDITAR_COMPLETO', {
        buscaHost: antigo.nome, buscaPat: antigo.patrimonio, buscaSerie: antigo.serie,
        hostname: editada.nome, patrimonio: editada.patrimonio, serie: editada.serie,
        andar, local: editada.local, setor: editada.setor, ip: editada.ip,
        office: editada.office, itom: editada.itom, coordenador: editada.coordenador
    });
    fecharModal('modal-editar');
    atualizarTudo();
    aviso('Alterações salvas.');
}

async function excluirMaquina(id) {
    const achado = acharMaquina(id);
    if (!achado) return;
    const { setor, idx, m } = achado;
    if (!await confirmar('Excluir equipamento', `${m.nome} será removida da planilha. Essa ação não pode ser desfeita.`, 'Excluir')) return;

    setor.maquinas.splice(idx, 1);
    registrarHistorico('Exclusão de ativo', `${m.nome} removida de ${setor.andar} / ${m.local}.`);
    await enviarParaPlanilha('EXCLUIR', { hostname: m.nome, patrimonio: m.patrimonio, serie: m.serie });
    atualizarTudo();
    aviso(`${m.nome} excluída.`);
}

async function excluirAndar(andar) {
    const maquinas = inventario.filter((s) => s.andar === andar).flatMap((s) => s.maquinas);
    if (!await confirmar('Excluir andar inteiro', `O andar "${andar}" e as ${maquinas.length} máquinas dele serão removidos da planilha. Essa ação não pode ser desfeita.`, `Excluir ${maquinas.length} máquinas`)) return;

    inventario = inventario.filter((s) => s.andar !== andar);
    registrarHistorico('Exclusão de andar', `${andar} removido com ${maquinas.length} máquinas.`);
    // Antes o andar sumia só da tela; agora cada máquina é excluída na planilha.
    for (const m of maquinas) {
        await enviarParaPlanilha('EXCLUIR', { hostname: m.nome, patrimonio: m.patrimonio, serie: m.serie });
    }
    atualizarTudo();
    aviso(`${andar} excluído.`);
}

// -----------------------------------------------------------------------------
// 13. Dados de demonstração (fictícios)
// -----------------------------------------------------------------------------
function gerarDadosDemo() {
    const estrutura = [
        ['Térreo', ['Recepção', 'Pronto Atendimento', 'Farmácia'], 'Ana Costa'],
        ['1º Andar', ['Ambulatório', 'Faturamento', 'Laboratório'], 'Bruno Lima'],
        ['2º Andar', ['Internação A', 'Internação B', 'Posto de Enfermagem'], 'Carla Souza'],
        ['3º Andar', ['UTI Adulto', 'Centro Cirúrgico'], 'Diego Alves'],
        ['4º Andar', ['Administração', 'Recursos Humanos', 'TI'], 'Elisa Martins'],
        ['Subsolo', ['Almoxarifado', 'Manutenção'], 'Fábio Rocha']
    ];
    const prefixos = ['DHG', 'DTN', 'DELL', 'HP'];
    let seq = 1;
    return estrutura.map(([andar, locais, coord], ai) => ({
        id: `demo-${ai}`,
        andar,
        setor: locais[0],
        coordenador: coord,
        maquinas: locais.flatMap((local, li) => Array.from({ length: 3 + ((ai + li) % 4) }, (_, k) => {
            const n = seq++;
            const pre = prefixos[(n + li) % prefixos.length];
            return {
                id: `demo-m${n}`,
                nome: `${pre}-${String(1000 + n)}`,
                patrimonio: String(50000 + n * 7),
                serie: `SN${(n * 7919).toString(36).toUpperCase().padStart(6, '0')}`,
                local,
                office: (n % 3) ? 'Sim' : 'Não',
                ip: `192.168.${10 + ai}.${20 + li * 10 + k}`,
                itom: (n % 4) ? 'Sim' : 'Não',
                setor: local,
                coordenador: coord,
                fabricante: { DHG: 'Lenovo', DTN: 'Daten', DELL: 'Dell', HP: 'HP' }[pre]
            };
        }))
    }));
}

// -----------------------------------------------------------------------------
// 14. Eventos
// -----------------------------------------------------------------------------
function ligarEventos() {
    $('form-login').addEventListener('submit', entrar);
    $('btn-ver-senha').addEventListener('click', () => {
        const campo = $('login-senha');
        const mostrar = campo.type === 'password';
        campo.type = mostrar ? 'text' : 'password';
        $('btn-ver-senha').innerHTML = icone(mostrar ? 'olho-off' : 'olho');
        $('btn-ver-senha').setAttribute('aria-label', mostrar ? 'Ocultar senha' : 'Mostrar senha');
    });

    document.querySelectorAll('.nav-item').forEach((b) => b.addEventListener('click', () => mudarAba(b.dataset.aba)));
    $('btn-menu').addEventListener('click', () => document.body.classList.toggle('menu-aberto'));
    $('sombra-menu').addEventListener('click', () => document.body.classList.remove('menu-aberto'));
    $('btn-sincronizar').addEventListener('click', () => buscarDados());
    $('btn-sair').addEventListener('click', sair);
    $('btn-nova').addEventListener('click', abrirNova);
    $('btn-substituir').addEventListener('click', abrirSubstituir);
    $('btn-imprimir').addEventListener('click', () => window.print());
    $('btn-limpar-historico').addEventListener('click', limparHistorico);
    $('filtro-office').addEventListener('change', atualizarGraficoOfficeLocais);

    let atraso;
    $('busca-maquina').addEventListener('input', () => { clearTimeout(atraso); atraso = setTimeout(renderizarMaquinas, 150); });
    $('filtro-andar').addEventListener('change', renderizarMaquinas);
    $('filtro-local').addEventListener('change', renderizarMaquinas);

    $('form-nova').addEventListener('submit', salvarNova);
    $('nova-hostname').addEventListener('input', () => {
        const doHost = patrimonioDoHostname(valor('nova-hostname'));
        $('nova-patrimonio').placeholder = doHost ? `Pelo hostname: ${doHost}` : 'Deixe vazio se não houver';
    });
    $('form-editar').addEventListener('submit', salvarEdicao);
    $('form-substituir').addEventListener('submit', salvarSubstituicao);
    $('busca-substituir').addEventListener('input', buscarParaSubstituir);
    $('sugestoes-substituir').addEventListener('click', (e) => {
        const item = e.target.closest('.sugestao[data-id]');
        if (item) selecionarParaSubstituir(item.dataset.id);
    });

    // Fechar modais: botão, clique fora e tecla Esc
    document.querySelectorAll('.modal').forEach((modal) => {
        modal.addEventListener('click', (e) => {
            if (e.target === modal && modal.id !== 'modal-confirmar') fecharModal(modal.id);
            if (e.target.closest('[data-fechar]')) fecharModal(modal.id);
        });
    });
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (!$('modal-confirmar').hidden) return $('confirmar-nao').click();
        document.querySelectorAll('.modal:not([hidden])').forEach((m) => fecharModal(m.id));
        document.body.classList.remove('menu-aberto');
    });

    // Ações da lista (delegação: um único ouvinte para todos os botões)
    const lista = $('lista-andares');
    lista.addEventListener('click', (e) => {
        const alvo = e.target.closest('[data-acao]');
        if (!alvo) return;
        const acao = alvo.dataset.acao;
        if (acao !== 'alternar-andar' && acao !== 'alternar-local') e.stopPropagation();

        if (acao === 'alternar-andar') {
            const andar = alvo.dataset.andar;
            andaresAbertos.has(andar) ? andaresAbertos.delete(andar) : andaresAbertos.add(andar);
            alvo.parentElement.classList.toggle('fechado');
            alvo.setAttribute('aria-expanded', !alvo.parentElement.classList.contains('fechado'));
        } else if (acao === 'alternar-local') {
            const chave = alvo.dataset.chave;
            locaisAbertos.has(chave) ? locaisAbertos.delete(chave) : locaisAbertos.add(chave);
            alvo.parentElement.classList.toggle('fechado');
            alvo.setAttribute('aria-expanded', !alvo.parentElement.classList.contains('fechado'));
        } else if (acao === 'editar') abrirEditar(alvo.dataset.id);
        else if (acao === 'excluir') excluirMaquina(alvo.dataset.id);
        else if (acao === 'excluir-andar') excluirAndar(alvo.dataset.andar);
        else if (acao === 'copiar-ip') copiarIp(alvo);
    });
    lista.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role=button]')) {
            e.preventDefault();
            e.target.click();
        }
    });
}

// -----------------------------------------------------------------------------
// 15. Início
// -----------------------------------------------------------------------------
function iniciar() {
    carregarHistorico();
    ligarEventos();
    $('aviso-demo').hidden = !MODO_DEMO;

    sessao = lerSessao();
    if (sessao) iniciarApp();
    else $('login-nome').focus();

    if (!MODO_DEMO && CFG.intervaloSincronizacaoMin > 0) {
        setInterval(() => { if (sessao && document.visibilityState === 'visible') buscarDados({ silencioso: true }); },
            CFG.intervaloSincronizacaoMin * 60000);
    }
}

// Chart.js carrega com "defer"; o script espera a página toda.
if (document.readyState === 'complete') iniciar();
else window.addEventListener('load', iniciar);
