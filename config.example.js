/*  Copie este arquivo para "config.js" e preencha com os seus dados.
    O config.js está no .gitignore: ele NUNCA deve ir para o GitHub.
    Sem config.js (ou com webhookUrl vazio) o sistema abre em modo demonstração. */
window.INVENTATI_CONFIG = {
    // URL da implantação do Google Apps Script (termina em /exec)
    webhookUrl: '',

    // true  = a senha é conferida no Apps Script (recomendado, use com apps-script/Codigo.gs)
    // false = modo antigo: a senha é conferida no navegador (pouco seguro)
    validacaoNoServidor: true,

    // Só para o modo antigo (validacaoNoServidor: false)
    hashSenhaLegado: '',   // gere em ferramentas/gerar-hash.html
    usuariosLegado: [],    // ex.: ['maria.silva', 'joao.souza']

    // Quem pode limpar o histórico local
    administradores: [],

    // Sincronizar sozinho a cada X minutos (0 = desligado)
    intervaloSincronizacaoMin: 0
};
