<p align="center">
  <img src="assets/logo.png" alt="Logo do InventaTI" width="110">
</p>

<h1 align="center">InventaTI</h1>

<p align="center">Sistema web de inventário de equipamentos de TI para ambiente hospitalar.</p>

<p align="center">
  <img src="https://img.shields.io/badge/HTML5-E34F26?logo=html5&logoColor=white" alt="HTML5">
  <img src="https://img.shields.io/badge/CSS3-1572B6?logo=css3&logoColor=white" alt="CSS3">
  <img src="https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black" alt="JavaScript">
  <img src="https://img.shields.io/badge/Google%20Apps%20Script-4285F4?logo=google&logoColor=white" alt="Google Apps Script">
  <img src="https://img.shields.io/badge/Chart.js-FF6384?logo=chartdotjs&logoColor=white" alt="Chart.js">
</p>

---

## Sobre o projeto

Criei o InventaTI para resolver um problema real do meu trabalho no suporte de TI de um hospital: o controle das máquinas ficava espalhado em planilhas e era difícil saber **onde estava cada computador, qual IP usava e se tinha Office ou o agente de monitoramento instalado**.

O sistema é usado pela equipe de suporte no dia a dia e organiza os equipamentos por **andar → local → máquina**.

> Os prints abaixo usam o **modo demonstração**, com dados fictícios. Nenhum dado do hospital está neste repositório.

## Telas

| Painel | Máquinas |
|---|---|
| ![Painel](img/painel.png) | ![Máquinas](img/maquinas.png) |

| Login | Cadastro |
|---|---|
| ![Login](img/login.png) | ![Nova máquina](img/nova-maquina.png) |

## Funcionalidades

- **Painel** com totais, equipamentos por andar, fabricantes e cobertura do pacote Office por local
- **Lista agrupada** por andar e local, com busca por hostname, patrimônio, série, IP ou coordenador
- **Cadastro, edição e exclusão** de equipamentos, com validação de IP e aviso de hostname repetido
- **Substituição rápida**: troca a máquina mantendo andar, local e coordenador
- **Copiar IP** com um clique (agiliza o acesso remoto)
- **Histórico** das alterações feitas no navegador
- **Exportação em PDF** pelo próprio navegador
- **Responsivo**: funciona no celular durante a ronda pelos andares

## Arquitetura

```
Navegador (HTML/CSS/JS)  ──GET/POST──►  Google Apps Script  ──►  Google Planilhas
```

- **Front-end** estático, sem framework, hospedado no Netlify
- **Back-end** em Google Apps Script, publicado como aplicativo web
- **Banco de dados**: Google Planilhas, que a equipe já usava
- **Gráficos** com Chart.js (com reserva em HTML se a biblioteca não carregar)

## Segurança

- O link do Apps Script e os usuários **não ficam no código**: ficam em `config.js`, que está no `.gitignore`
- A senha é conferida **no servidor** (Apps Script), comparando o hash SHA-256 com o valor guardado nas Propriedades do script
- Toda leitura e gravação na planilha exige usuário e chave válidos
- Os dados vindos da planilha são escapados antes de ir para a tela (proteção contra XSS)
- Cabeçalhos de segurança e `noindex` no Netlify (`_headers`)

## Como rodar

1. Clone o repositório e abra o `index.html` no navegador.
   Sem `config.js`, o sistema abre em **modo demonstração** (qualquer nome e senha).
2. Para usar com uma planilha de verdade:
   - Copie `config.example.js` para `config.js` e coloque a URL do Apps Script
   - Cole `apps-script/Codigo.gs` no editor do Apps Script da planilha (instruções no próprio arquivo)
   - Gere o hash da senha em `ferramentas/gerar-hash.html`

## Estrutura

```
├── index.html
├── style.css
├── script.js
├── config.example.js      # modelo de configuração (o config.js real não vai para o Git)
├── assets/                # logo e favicon
├── apps-script/
│   └── Codigo.gs          # back-end: leitura, gravação, login e histórico
├── ferramentas/
│   └── gerar-hash.html    # gera o hash da senha offline
└── img/                   # prints com dados fictícios
```

## Autor

**Italo Willian Marques Resende** — Analista de Suporte e estudante de Análise e Desenvolvimento de Sistemas (PUC Minas)

[LinkedIn](https://www.linkedin.com/in/italo-willian-414795224/) · [GitHub](https://github.com/italowillian)
