/** Commandes prêtes à coller pour connecter un outil, la clé déjà glissée dedans. */
import { apiBase, mcpUrl } from '../app.ts';
import { type Child, h } from '../dom.ts';
import { sitePath, tr } from '../i18n.ts';
import { copyBtn, tabs } from '../ui.ts';

export function commands(secret: string) {
  const url = mcpUrl();
  const auth = `Bearer ${secret}`;
  return {
    claude: `claude mcp add --transport http kerno ${url} --header "Authorization: ${auth}"`,
    // Claude Code : plugin (serveur, compétence mémoire, rappel de session), connexion OAuth sans clé.
    plugin: '/plugin marketplace add EtienneLescot/kerno-claude-code\n/plugin install kerno@kerno',
    cursor: JSON.stringify({ mcpServers: { kerno: { url, headers: { Authorization: auth } } } }, null, 2),
    // Antigravity (Google) : serveur distant sous la clé `serverUrl`, et non `url`.
    antigravity: JSON.stringify(
      { mcpServers: { kerno: { serverUrl: url, headers: { Authorization: auth } } } },
      null,
      2,
    ),
    generic: JSON.stringify(
      { mcpServers: { kerno: { type: 'http', url, headers: { Authorization: auth } } } },
      null,
      2,
    ),
    curl: `curl ${apiBase()}/me -H "Authorization: ${auth}"`,
    // Codex (CLI, IDE, app) : connexion OAuth, sans clé dans la configuration.
    codex: `codex mcp add kerno --url ${url}\ncodex mcp login kerno`,
  };
}

function codeBlock(code: string) {
  const m = /^(claude|curl|codex|\/plugin) /.exec(code);
  return h(
    'pre',
    { class: 'code' },
    h('code', {}, m ? [h('span', { class: 'k' }, m[1]!), code.slice(m[1]!.length)] : code),
  );
}

/**
 * Onglets Claude / Claude Code / Codex / Cursor / Antigravity / autre client MCP / API. `intro` (la clé prête) s'affiche en
 * tête des onglets qui s'en servent ; Claude et Codex se connectent par OAuth, sans clé.
 */
export function commandTabs(secret: string, intro?: Child) {
  const c = commands(secret);
  const once = tr({
    fr: 'La clé ne sera plus affichée après cette page.',
    en: 'The key will not be shown again after this page.',
  });
  const copied = tr({ fr: 'Copié', en: 'Copied' });
  const copyCommands = tr({ fr: 'Copier les commandes', en: 'Copy the commands' });
  const copyCommand = tr({ fr: 'Copier la commande', en: 'Copy the command' });
  const copyBlock = tr({ fr: 'Copier le bloc', en: 'Copy the block' });
  const panel = (lead: Child, code: string, copy: string) => [
    intro ?? null,
    h('p', {}, lead),
    codeBlock(code),
    h(
      'div',
      { class: 'row' },
      copyBtn(() => code, copy, copied),
      h('span', { class: 'hint' }, once),
    ),
  ];
  const url = mcpUrl();
  const claudeApp = {
    label: tr({ fr: 'Claude (web, Desktop, mobile)', en: 'Claude (web, desktop, mobile)' }),
    panel: () => [
      h(
        'ol',
        {},
        h(
          'li',
          {},
          tr({
            fr: 'Sur claude.ai ou dans l’app Claude Desktop : Personnaliser › Connecteurs.',
            en: 'On claude.ai or in the Claude Desktop app: Customize › Connectors.',
          }),
        ),
        h(
          'li',
          {},
          tr({
            fr: '« + Ajouter » › « Ajouter un connecteur personnalisé » (offre gratuite : directement ce bouton).',
            en: '“+ Add” › “Add custom connector” (on the free plan, this button appears directly).',
          }),
        ),
        h(
          'li',
          {},
          tr({
            fr: ['Nom : ', h('code', {}, 'Kerno'), ', URL du serveur :'],
            en: ['Name: ', h('code', {}, 'Kerno'), ', server URL:'],
          }),
        ),
      ),
      codeBlock(url),
      h(
        'p',
        {},
        tr({
          fr: 'Validez, cliquez sur « Se connecter » et autorisez l’accès : pas de clé à coller. Le connecteur sert ensuite partout avec votre compte Claude, y compris dans l’app mobile (menu + › Plug-ins d’une conversation). Claude s’en sert ensuite comme mémoire ; s’il répond avec sa seule mémoire intégrée, nommez Kerno : « regarde dans Kerno… ».',
          en: 'Confirm, click “Connect” and allow access: there is no key to paste. The connector then works everywhere with your Claude account, including the mobile app (the + menu › Plugins in a conversation). Claude then uses it as its memory; if it answers from its built-in memory alone, name Kerno: “check Kerno…”.',
        }),
      ),
      h(
        'div',
        { class: 'row' },
        copyBtn(() => url, tr({ fr: 'Copier l’adresse', en: 'Copy the URL' }), copied),
      ),
    ],
  };
  const claudeCode = {
    label: 'Claude Code',
    panel: () => [
      intro ?? null,
      h(
        'p',
        {},
        tr({
          fr: 'Dans Claude Code, installez le plugin Kerno :',
          en: 'In Claude Code, install the Kerno plugin:',
        }),
      ),
      codeBlock(c.plugin),
      h(
        'p',
        {},
        tr({
          fr: [
            'Redémarrez Claude Code, tapez ',
            h('code', {}, '/mcp'),
            ', sélectionnez ',
            h('code', {}, 'kerno'),
            ' puis « Authenticate » et autorisez l’accès : pas de clé à coller.',
          ],
          en: [
            'Restart Claude Code, type ',
            h('code', {}, '/mcp'),
            ', select ',
            h('code', {}, 'kerno'),
            ', then “Authenticate” and allow access: there is no key to paste.',
          ],
        }),
      ),
      h(
        'div',
        { class: 'row' },
        copyBtn(() => c.plugin, copyCommands, copied),
      ),
      h(
        'p',
        { class: 'hint' },
        tr({
          fr: 'Sans plugin, avec la clé de cette page, dans un terminal :',
          en: 'Without the plugin, using the key from this page, in a terminal:',
        }),
      ),
      codeBlock(c.claude),
      h(
        'div',
        { class: 'row' },
        copyBtn(() => c.claude, copyCommand, copied),
        h('span', { class: 'hint' }, once),
      ),
    ],
  };
  return tabs(tr({ fr: 'Outil à connecter', en: 'Tool to connect' }), [
    claudeApp,
    claudeCode,
    {
      label: 'Codex',
      panel: () => [
        h(
          'p',
          {},
          tr({
            fr: 'Dans un terminal, puis autorisez l’accès dans le navigateur (pas de clé à coller) :',
            en: 'In a terminal, then allow access in the browser (there is no key to paste):',
          }),
        ),
        codeBlock(c.codex),
        h(
          'div',
          { class: 'row' },
          copyBtn(() => c.codex, copyCommands, copied),
        ),
      ],
    },
    {
      label: 'Cursor',
      panel: () =>
        panel(
          tr({
            fr: ['Ajoutez ce bloc à ', h('code', {}, '~/.cursor/mcp.json'), ', ou au fichier du projet :'],
            en: ['Add this block to ', h('code', {}, '~/.cursor/mcp.json'), ', or to the project file:'],
          }),
          c.cursor,
          copyBlock,
        ),
    },
    {
      label: 'Antigravity',
      panel: () => [
        ...panel(
          tr({
            fr: [
              'Ajoutez ce bloc à ',
              h('code', {}, '~/.gemini/config/mcp_config.json'),
              ' (Windows : ',
              h('code', {}, '%USERPROFILE%\\.gemini\\config\\mcp_config.json'),
              '), puis rechargez les serveurs MCP. La clé est bien ',
              h('code', {}, 'serverUrl'),
              ', pas ',
              h('code', {}, 'url'),
              ' :',
            ],
            en: [
              'Add this block to ',
              h('code', {}, '~/.gemini/config/mcp_config.json'),
              ' (Windows: ',
              h('code', {}, '%USERPROFILE%\\.gemini\\config\\mcp_config.json'),
              '), then reload the MCP servers. The key is ',
              h('code', {}, 'serverUrl'),
              ', not ',
              h('code', {}, 'url'),
              ':',
            ],
          }),
          c.antigravity,
          copyBlock,
        ),
        h(
          'p',
          { class: 'hint' },
          tr({
            fr: [
              'Sans clé : gardez seulement ',
              h('code', {}, 'serverUrl'),
              ' ; Antigravity lance alors l’OAuth et vous demande de coller le code affiché dans le navigateur. ',
            ],
            en: [
              'Without a key: keep only ',
              h('code', {}, 'serverUrl'),
              '; Antigravity then starts OAuth and asks you to paste the code shown in the browser. ',
            ],
          }),
          h(
            'a',
            { href: `https://kerno.md${sitePath('antigravity')}`, target: '_blank', rel: 'noopener' },
            tr({ fr: 'Pas-à-pas', en: 'Step-by-step' }),
          ),
        ),
      ],
    },
    {
      label: tr({ fr: 'Autre client MCP', en: 'Other MCP client' }),
      panel: () =>
        panel(
          tr({
            fr: 'Serveur MCP distant, transport HTTP (Streamable HTTP). Adaptez les noms de champs à votre client :',
            en: 'Remote MCP server, HTTP transport (Streamable HTTP). Adapt the field names to your client:',
          }),
          c.generic,
          copyBlock,
        ),
    },
    {
      label: 'API',
      panel: () =>
        panel(
          tr({
            fr: ['Vérifiez l’accès à l’API REST (', h('code', {}, apiBase()), ') :'],
            en: ['Check access to the REST API (', h('code', {}, apiBase()), '):'],
          }),
          c.curl,
          copyCommand,
        ),
    },
  ]);
}
