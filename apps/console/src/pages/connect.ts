// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/**
 * Connecter un assistant : pas-à-pas par outil (Claude, ChatGPT, Claude Code, Codex, Le Chat, Cursor,
 * Antigravity, autre client MCP, API). Les assistants qui savent faire l'OAuth se branchent sans clé ;
 * pour les autres, une clé se crée depuis l'onglet et la configuration s'affiche avec la clé dedans.
 * Page toujours accessible (bouton de la barre latérale), en plus du premier pas.
 */
import { get, post } from '../api.ts';
import { apiBase, can, errorText, invalidateNav, link, mcpUrl, notice, type Org } from '../app.ts';
import { append, type Child, clear, h } from '../dom.ts';
import { type SitePage, sitePath, tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import { btn, copyBtn, pageHead, tabs } from '../ui.ts';
import { namesOf, relTime } from '../words.ts';

const DAY = 86_400_000;

/** Clé pour un outil (90 jours) ; un membre ne dépasse pas ses propres droits. Renvoie le secret. */
export async function createToolKey(o: Org, name: string) {
  const org = await get<any>(`/api/cp/orgs/${o.id}`);
  const perms = can(o, 'admin')
    ? ['read', 'write', 'append', 'claim']
    : namesOf(org.member_baseline_perms & 15);
  if (!perms.length)
    throw new Error(
      tr({
        fr: 'Vos droits ne permettent pas de créer une clé : demandez-en une à un administrateur.',
        en: 'Your permissions do not allow you to create a key: ask an admin for one.',
      }),
    );
  const r = await post<{ key: string }>(`/api/cp/orgs/${o.id}/api-keys`, {
    name,
    scopes: [{ pattern: '*', perms }],
    expires_at: new Date(Date.now() + 90 * DAY).toISOString(),
  });
  invalidateNav(o.id);
  return r.key;
}

export function commands(secret: string) {
  const url = mcpUrl();
  const auth = `Bearer ${secret}`;
  return {
    claude: `claude mcp add --transport http kerno ${url} --header "Authorization: ${auth}"`,
    // Claude Code : plugin (serveur, compétence d'usage, rappel de session), connexion OAuth sans clé.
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

const guideLink = (page: SitePage, hash = '') =>
  h(
    'a',
    { href: `https://kerno.md${sitePath(page)}${hash}`, target: '_blank', rel: 'noopener' },
    tr({ fr: 'Pas-à-pas détaillé', en: 'Detailed guide' }),
  );

/** Création d'une clé pour un outil (onglets qui en ont besoin), quand aucune n'est encore prête. */
export type MakeKey = (tool: string) => Promise<{ name: string; secret: string }>;

/**
 * Onglets par assistant. `secret` : clé déjà prête (premier pas), glissée dans les commandes ; sinon
 * `makeKey` permet d'en créer une depuis l'onglet. `intro` s'affiche en tête des onglets qui s'en servent.
 */
export function commandTabs(secret: string | null, intro?: Child, makeKey?: MakeKey) {
  let key = secret;
  let keyIntro: Child = intro ?? null;
  const once = tr({
    fr: 'La clé ne sera plus affichée après cette page.',
    en: 'The key will not be shown again after this page.',
  });
  const copied = tr({ fr: 'Copié', en: 'Copied' });
  const copyCommands = tr({ fr: 'Copier les commandes', en: 'Copy the commands' });
  const copyCommand = tr({ fr: 'Copier la commande', en: 'Copy the command' });
  const copyBlock = tr({ fr: 'Copier le bloc', en: 'Copy the block' });
  const copyUrl = tr({ fr: 'Copier l’adresse', en: 'Copy the URL' });
  const url = mcpUrl();
  const noKey = tr({
    fr: 'Pas de clé à coller : l’accès se donne d’un clic, et se retire depuis Clés API.',
    en: 'No key to paste: access is granted in one click, and can be removed from API keys.',
  });

  /** Bloc qui demande une clé : commande prête si la clé existe, sinon bouton pour la créer. */
  const keyed = (tool: string, lead: Child, code: (s: string) => string, copy: string): Child => {
    const box = h('div', { class: 'keyed' });
    const draw = () => {
      clear(box);
      if (key) {
        append(box, [
          keyIntro,
          h('p', {}, lead),
          codeBlock(code(key)),
          h(
            'div',
            { class: 'row' },
            copyBtn(() => code(key!), copy, copied),
            h('span', { class: 'hint' }, once),
          ),
        ]);
        return;
      }
      const slot = h('div');
      append(box, [
        h('p', {}, lead),
        h(
          'p',
          { class: 'hint' },
          tr({
            fr: 'Cet outil se connecte avec une clé API. Créez-la ici : la configuration prête à coller s’affichera, la clé déjà dedans.',
            en: 'This tool connects with an API key. Create it here: the ready-to-paste configuration will appear, with the key already in it.',
          }),
        ),
        makeKey
          ? h(
              'div',
              { class: 'row' },
              btn(
                [icon('plus'), tr({ fr: 'Créer une clé pour cet outil', en: 'Create a key for this tool' })],
                () =>
                  void makeKey(tool)
                    .then((k) => {
                      key = k.secret;
                      keyIntro = h(
                        'p',
                        {},
                        tr({
                          fr: ['Une clé ', h('b', {}, k.name), ' est prête, avec accès à tout l’espace.'],
                          en: [
                            'A key ',
                            h('b', {}, k.name),
                            ' is ready, with access to the whole workspace.',
                          ],
                        }),
                      );
                      draw();
                      box.querySelector<HTMLElement>('pre')?.focus();
                    })
                    .catch((e) => {
                      clear(slot);
                      append(slot, [notice('error', errorText(e))]);
                    }),
                'primary',
              ),
            )
          : null,
        slot,
      ]);
    };
    draw();
    return box;
  };

  const steps = (...items: Child[]) =>
    h(
      'ol',
      {},
      items.map((x) => h('li', {}, x)),
    );
  const urlBlock = () => [
    codeBlock(url),
    h(
      'div',
      { class: 'row' },
      copyBtn(() => url, copyUrl, copied),
    ),
  ];

  const claudeApp = {
    label: tr({ fr: 'Claude (web, Desktop, mobile)', en: 'Claude (web, desktop, mobile)' }),
    panel: () => [
      steps(
        tr({
          fr: 'Sur claude.ai ou dans l’app Claude Desktop : Personnaliser › Connecteurs.',
          en: 'On claude.ai or in the Claude Desktop app: Customize › Connectors.',
        }),
        tr({
          fr: '« + Ajouter » › « Ajouter un connecteur personnalisé » (offre gratuite : directement ce bouton).',
          en: '“+ Add” › “Add custom connector” (on the free plan, this button appears directly).',
        }),
        tr({
          fr: ['Nom : ', h('code', {}, 'Kerno'), ', URL du serveur :'],
          en: ['Name: ', h('code', {}, 'Kerno'), ', server URL:'],
        }),
      ),
      urlBlock(),
      h(
        'p',
        {},
        tr({
          fr: 'Validez, cliquez sur « Se connecter » et autorisez l’accès : pas de clé à coller. Le connecteur sert ensuite partout avec votre compte Claude, y compris dans l’app mobile (menu + › Plug-ins d’une conversation). Claude s’en sert ensuite par défaut ; s’il répond avec sa seule mémoire intégrée, nommez Kerno : « regarde dans Kerno… ».',
          en: 'Confirm, click “Connect” and allow access: there is no key to paste. The connector then works everywhere with your Claude account, including the mobile app (the + menu › Plugins in a conversation). Claude then uses it by default; if it answers from its built-in memory alone, name Kerno: “check Kerno…”.',
        }),
      ),
      h('p', { class: 'hint' }, guideLink('claude')),
    ],
  };

  const chatgpt = {
    label: 'ChatGPT',
    panel: () => [
      steps(
        tr({
          fr: [
            'Sur ',
            h('code', {}, 'chatgpt.com'),
            ', dans un navigateur (pas depuis l’app mobile) : ouvrez Plugins, puis « Ajouter » › « Ajouter un serveur MCP personnalisé ».',
          ],
          en: [
            'On ',
            h('code', {}, 'chatgpt.com'),
            ', in a browser (not from the mobile app): open Plugins, then “Add” › “Add custom MCP server”.',
          ],
        }),
        tr({
          fr: ['Nom : ', h('code', {}, 'Kerno'), ', authentification : OAuth, URL du serveur :'],
          en: ['Name: ', h('code', {}, 'Kerno'), ', authentication: OAuth, server URL:'],
        }),
      ),
      urlBlock(),
      h(
        'p',
        {},
        tr({
          fr: 'Cochez « Je comprends et souhaite continuer », validez, puis connectez-vous et autorisez l’accès : pas de clé à coller. ChatGPT a sa propre mémoire : s’il ne passe pas par Kerno, nommez-le dans votre message.',
          en: 'Tick “I understand and want to continue”, confirm, then sign in and allow access: there is no key to paste. ChatGPT has its own memory: if it does not go through Kerno, name Kerno in your message.',
        }),
      ),
      h(
        'p',
        { class: 'hint' },
        tr({
          fr: 'Selon votre offre ChatGPT, les serveurs personnalisés peuvent être limités à la lecture ou réservés aux administrateurs. ',
          en: 'Depending on your ChatGPT plan, custom servers may be read-only or restricted to admins. ',
        }),
        guideLink('chatgpt'),
      ),
    ],
  };

  const claudeCode = {
    label: 'Claude Code',
    panel: () => {
      const plugin = commands('').plugin;
      return [
        h(
          'p',
          {},
          tr({
            fr: 'Dans Claude Code (terminal, éditeur ou app Desktop), installez le plugin Kerno :',
            en: 'In Claude Code (terminal, editor or desktop app), install the Kerno plugin:',
          }),
        ),
        codeBlock(plugin),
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
          copyBtn(() => plugin, copyCommands, copied),
        ),
        keyed(
          'claude-code',
          h(
            'span',
            { class: 'hint' },
            tr({
              fr: 'Sans plugin, avec une clé, dans un terminal :',
              en: 'Without the plugin, using a key, in a terminal:',
            }),
          ),
          (s) => commands(s).claude,
          copyCommand,
        ),
      ];
    },
  };

  const codex = {
    label: 'Codex',
    panel: () => {
      const c = commands('').codex;
      return [
        h(
          'p',
          {},
          tr({
            fr: 'Dans un terminal, puis autorisez l’accès dans le navigateur (pas de clé à coller). La connexion sert à Codex en ligne de commande, dans l’éditeur et dans l’app :',
            en: 'In a terminal, then allow access in the browser (there is no key to paste). The connection works for Codex on the command line, in the editor and in the app:',
          }),
        ),
        codeBlock(c),
        h(
          'div',
          { class: 'row' },
          copyBtn(() => c, copyCommands, copied),
        ),
      ];
    },
  };

  const leChat = {
    label: 'Le Chat',
    panel: () => [
      steps(
        tr({
          fr: 'Dans Le Chat (Mistral AI) : panneau latéral › Intelligence › Connecteurs.',
          en: 'In Le Chat (Mistral AI): side panel › Intelligence › Connectors.',
        }),
        tr({
          fr: '« + Ajouter un connecteur » › onglet « Connecteur MCP personnalisé ».',
          en: '“+ Add Connector” › “Custom MCP Connector” tab.',
        }),
        tr({
          fr: ['Nom : ', h('code', {}, 'Kerno'), ', URL du serveur :'],
          en: ['Name: ', h('code', {}, 'Kerno'), ', server URL:'],
        }),
      ),
      urlBlock(),
      h(
        'p',
        {},
        tr({
          fr: `Cliquez sur « Connecter » et autorisez l’accès. ${noKey}`,
          en: `Click “Connect” and allow access. ${noKey}`,
        }),
      ),
      h('p', { class: 'hint' }, guideLink('leChat')),
    ],
  };

  const items = [
    claudeApp,
    chatgpt,
    claudeCode,
    codex,
    leChat,
    {
      label: 'Cursor',
      panel: () =>
        keyed(
          'cursor',
          tr({
            fr: ['Ajoutez ce bloc à ', h('code', {}, '~/.cursor/mcp.json'), ', ou au fichier du projet :'],
            en: ['Add this block to ', h('code', {}, '~/.cursor/mcp.json'), ', or to the project file:'],
          }),
          (s) => commands(s).cursor,
          copyBlock,
        ),
    },
    {
      label: 'Antigravity',
      panel: () => [
        keyed(
          'antigravity',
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
          (s) => commands(s).antigravity,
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
          guideLink('antigravity'),
        ),
      ],
    },
    {
      label: tr({ fr: 'Autre client MCP', en: 'Other MCP client' }),
      panel: () =>
        keyed(
          'client-mcp',
          tr({
            fr: 'Serveur MCP distant, transport HTTP (Streamable HTTP). Adaptez les noms de champs à votre client :',
            en: 'Remote MCP server, HTTP transport (Streamable HTTP). Adapt the field names to your client:',
          }),
          (s) => commands(s).generic,
          copyBlock,
        ),
    },
    {
      label: 'API',
      panel: () =>
        keyed(
          'api',
          tr({
            fr: ['Vérifiez l’accès à l’API REST (', h('code', {}, apiBase()), ') :'],
            en: ['Check access to the REST API (', h('code', {}, apiBase()), '):'],
          }),
          (s) => commands(s).curl,
          copyCommand,
        ),
    },
  ];
  return tabs(tr({ fr: 'Assistant à connecter', en: 'Assistant to connect' }), items);
}

/** Libellé court du bouton permanent (barre latérale, barre du haut sur mobile). */
export const CONNECT_LABEL = tr({ fr: 'Connecter un assistant', en: 'Connect an assistant' });

/** Page « Connecter un assistant », accessible depuis toutes les pages de l'espace. */
export async function connectPage(o: Org): Promise<Child[]> {
  const base = `/orgs/${o.slug}`;
  const keys = await get<any[]>(`/api/cp/orgs/${o.id}/api-keys`);
  const live = keys.filter((k) => !k.revoked_at);
  const connectors = live.filter((k) => String(k.name).startsWith('Connecteur '));
  const makeKey: MakeKey = async (tool) => {
    const taken = new Set(keys.map((k) => k.name));
    let name = tool;
    for (let i = 2; taken.has(name); i++) name = `${tool}-${i}`;
    const secret = await createToolKey(o, name);
    keys.push({ name });
    return { name, secret };
  };

  const already = connectors.length
    ? h(
        'section',
        { class: 'card' },
        h(
          'div',
          { class: 'card-b' },
          h('h2', { class: 'sec' }, tr({ fr: 'Déjà connectés', en: 'Already connected' })),
          h(
            'ul',
            { class: 'list' },
            connectors.map((k) =>
              h(
                'li',
                {},
                h('span', { class: 'nm' }, String(k.name).slice('Connecteur '.length)),
                h(
                  'span',
                  { class: 'st' },
                  h('span', { class: k.last_used_at ? 'dot live' : 'dot', 'aria-hidden': 'true' }),
                  k.last_used_at
                    ? tr({
                        fr: `dernière requête ${relTime(k.last_used_at)}`,
                        en: `last request ${relTime(k.last_used_at)}`,
                      })
                    : tr({ fr: 'pas encore utilisé', en: 'not used yet' }),
                ),
              ),
            ),
          ),
        ),
      )
    : null;

  const after = h(
    'section',
    { class: 'card' },
    h(
      'div',
      { class: 'card-b' },
      h('h2', { class: 'sec' }, tr({ fr: 'Ensuite', en: 'Then' })),
      h(
        'ul',
        {},
        h(
          'li',
          {},
          tr({
            fr: 'Parlez à votre assistant comme d’habitude : il range et retrouve les projets, tâches, documents et décisions de l’espace, et vous les présente sous la forme voulue (tableau, document, résumé).',
            en: 'Talk to your assistant as usual: it stores and finds the workspace’s projects, tasks, documents and decisions, and presents them the way you want (a board, a document, a summary).',
          }),
        ),
        h(
          'li',
          {},
          tr({
            fr: 'S’il répond sans passer par Kerno, nommez-le une fois : « regarde dans Kerno où en est le projet ».',
            en: 'If it answers without going through Kerno, name it once: “check Kerno for the project status”.',
          }),
        ),
        h(
          'li',
          {},
          tr({
            fr: 'Branchez plusieurs assistants : ils travaillent tous sur les mêmes données.',
            en: 'Connect several assistants: they all work on the same data.',
          }),
          can(o, 'admin')
            ? [
                ' ',
                link(`${base}/members?inviter=1`, tr({ fr: 'Invitez l’équipe', en: 'Invite your team' })),
                tr({
                  fr: ' : chacun connecte le sien.',
                  en: ': everyone connects their own.',
                }),
              ]
            : null,
        ),
      ),
      h(
        'p',
        { class: 'hint' },
        h(
          'a',
          { href: `https://kerno.md${sitePath('guides')}`, target: '_blank', rel: 'noopener' },
          tr({ fr: 'Tous les guides', en: 'All guides' }),
        ),
      ),
    ),
  );

  return [
    pageHead(
      CONNECT_LABEL,
      tr({
        fr: 'Kerno n’a pas d’écran à lui : votre équipe y travaille depuis son assistant IA. Branchez-le une fois, il s’en sert ensuite tout seul.',
        en: 'Kerno has no screen of its own: your team works on it from their AI assistant. Connect it once, and it uses Kerno on its own from then on.',
      }),
    ),
    already,
    h(
      'section',
      { class: 'card' },
      h('h2', { class: 'sr-only' }, tr({ fr: 'Choisir un assistant', en: 'Choose an assistant' })),
      commandTabs(null, undefined, makeKey),
    ),
    after,
  ];
}
