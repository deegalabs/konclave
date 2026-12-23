// The public roadmap: where Konclave goes next, one step at a time, each step pointing at the GitHub
// issues and pull requests where the work is tracked. It is a plan, not a promise, and it carries no
// amounts or hour estimates (a test holds that): those belong to the founders' working notes.
//
// Each ref's title and GitHub state live in roadmap-refs.ts, written by scripts/roadmap-sync.mjs and
// committed, so showing them needs no network call (no third party learns who reads the docs). Add a
// ref to a step here, then run the script.

import type { L } from './content'

export const REPO = 'deegalabs/konclave'

/** When a person last re-read the step texts below against the issues. Shown on the page. Set by hand:
 *  the script dates GitHub's states separately (REFS_AS_OF), and never this. */
export const ROADMAP_AS_OF = { iso: '2026-12-21', 'pt-BR': '21 de dezembro de 2026', en: '21 December 2026' }

export type RefKind = 'issue' | 'pull'
export type Ref = { kind: RefKind; n: number }
export type StageStatus = 'now' | 'next' | 'planned' | 'later'

export type Stage = {
  id: string
  /** The step's place in the order. Only the numbered steps have one; work outside the order does not. */
  n?: number
  status: StageStatus
  title: L
  body: L
  refs: Ref[]
}

const issue = (n: number): Ref => ({ kind: 'issue', n })
const pull = (n: number): Ref => ({ kind: 'pull', n })

export const refKey = (r: Ref): string => `${r.kind}:${r.n}`

export const refUrl = (r: Ref): string =>
  `https://github.com/${REPO}/${r.kind === 'pull' ? 'pull' : 'issues'}/${r.n}`

/** Current work that keeps the vault working as the network changes. It has a date set by the network, so it runs
 *  alongside the steps and has no place in their order. */
export const ROADMAP_NOW: Stage[] = [
  {
    id: 'network-upgrade-nu8',
    status: 'now',
    title: { 'pt-BR': 'Acompanhar a atualização da rede (NU8)', en: 'Keep up with the network upgrade (NU8)' },
    body: {
      'pt-BR':
        'A NU8 ativou na mainnet em 17 de dezembro de 2026 (UTC). Os pagamentos ficaram pausados de cerca de 80 minutos antes do bloco da atualização (um pagamento que move fundos entre pools, de cerca de 120 minutos antes) até o coordenador ser atualizado para ela, no mesmo dia. Desde a versão 0.27.2, o coordenador e o motor que ele usa montam transações para a NU8, e o módulo de assinatura do app as lê e confere, por meio de um backport da NU8 para as versões das bibliotecas librustzcash que o projeto já usava, fixado por commit, porque nenhuma versão publicada com esses números a traz. Um membro com uma versão do app anterior à 0.27.2 não consegue assinar esses pagamentos até atualizá-lo: recarregue a página ou instale a versão 0.27.2 ou posterior do app de desktop. A ponte local do app de desktop não pausa os pagamentos perto de uma atualização e só monta para a NU8 quando o motor que ela usa vem da versão 0.27.2 ou posterior (#1052). A ZIP 2009 diz que as carteiras devem passar à taxa menor a partir do bloco 3.590.000, minerado em 19 de novembro, e desde esse dia o coordenador a usa num cofre quando o aparelho de cada assento informou que a aceita; o primeiro pagamento em produção com ela está registrado (#847). Desde a versão 0.27.0, a estimativa de taxa do app conta duas ações para um pagamento que gasta uma nota, o número de ações que esse pagamento tem na mainnet. A estimativa continua usando a maior das duas taxas por ação que um aparelho aceita, então pode ficar acima da taxa que o coordenador paga quando a taxa menor já vale para o cofre, e um pagamento que gasta mais notas pode precisar de mais ações e custar mais do que a estimativa (#918).',
      en:
        'NU8 activated on mainnet on 17 December 2026 (UTC). Payments were paused from about 80 minutes before the upgrade block (a payment that moves funds between pools from about 120 minutes before) until the coordinator was updated for it, the same day. Since release 0.27.2, the coordinator and the engine it runs build transactions for NU8, and the app’s signing module reads and checks them, through a backport of NU8 to the versions of the librustzcash crates the project already used, pinned by commit, because no published release of those versions carries it. A member whose app is older than 0.27.2 cannot sign these payments until it is updated: reload the page, or install release 0.27.2 or later of the desktop app. The desktop app’s local bridge does not pause payments around an upgrade, and builds for NU8 only when the engine it is pointed at comes from release 0.27.2 or later (#1052). ZIP 2009 says wallets should switch to its lower fee from block 3,590,000, mined on 19 November, and since that day the coordinator uses it for a vault once every seat’s device has reported that it accepts it; the first production payment at that fee is on the record (#847). Since release 0.27.0, the app’s fee estimate counts a payment that spends one note as two actions, the number such a payment has on mainnet. The estimate still uses the higher of the two per-action rates a device accepts, so it can be above the fee the coordinator pays once the lower rate applies to the vault, and a payment that spends more notes can need more actions and cost more than the estimate (#918).',
    },
    refs: [pull(1323), issue(1052), issue(847), issue(918)],
  },
]

/** The steps, in the order we intend to work on them (a step may start before the one before it is done). */
export const ROADMAP_STEPS: Stage[] = [
  {
    id: 'own-defects',
    // The #605 sentences hold from the main merge of v0.22.0, before and after its draft is published.
    n: 0,
    status: 'now',
    title: { 'pt-BR': 'Consertar os nossos defeitos', en: 'Fix our own defects' },
    body: {
      'pt-BR':
        'Antes de qualquer coisa nova, na ordem em que pretendemos tratá-los: num cofre criado antes de 8/11/2026, um assento ainda livre que outro membro consegue ocupar para votar como o colega (#577); a aprovação, que ainda não fica presa ao que a proposta diz (#567); e o próprio app ainda não confere se o que o nosso servidor entrega é uma versão publicada (#605). Corrigido na versão 0.23.0: as aprovações são contadas por assento, e uma registrada antes de o cofre exigir assinaturas deixa de contar (#575). A primeira parte da #605 chegou com a versão 0.22.0: a partir dela, cada versão publica o SHA-256 de cada arquivo do app web, e scripts/verify-web.mjs compara o que o site no ar entrega com essa lista. Isso pode notar um app modificado entregue a quem roda o script, naquele momento; não impede um servidor comprometido, e o app instalado ainda não recusa uma atualização que não seja uma versão publicada. As versões 0.25.0 a 0.27.0 tornaram mais rigoroso o que um aparelho confere numa transação antes de assinar e o que uma restauração confere num backup; a aprovação ainda não fica presa ao que a proposta diz (#567), e as notas de cada versão dizem o que mudou. Esta etapa e a etapa 1 podem andar ao mesmo tempo.',
      en:
        'Before anything new, in the order we intend to take them: on a vault created before 8 November 2026, an unclaimed seat another member can take and then vote as its owner (#577); approvals, which are not yet tied to what the proposal says (#567); and the app itself does not yet check that what our server sends is a published release (#605). Fixed in release 0.23.0: approvals are counted by seat, and one recorded before the vault required signatures no longer counts (#575). The first part of #605 came with release 0.22.0: from that release on, each release publishes the SHA-256 of every file of the web app, and scripts/verify-web.mjs compares what the live site serves with that list. It can notice a modified app served to whoever runs it, at that moment; it does not stop a compromised host, and the installed app does not yet refuse an update that is not a release. Releases 0.25.0 to 0.27.0 tightened what a device checks in a transaction before it signs, and what a restore checks in a backup; approvals are still not tied to what the proposal says (#567), and each release’s notes say what changed. This step and step 1 can move at the same time.',
    },
    refs: [issue(575), issue(577), issue(567), issue(605)],
  },
  {
    id: 'measure-design-review',
    n: 1,
    status: 'next',
    title: { 'pt-BR': 'Medir, desenhar e revisar', en: 'Measure, design and review' },
    body: {
      'pt-BR':
        'Parte desta etapa está feita: o tempo de gerar a prova de uma transação pequena (duas ações) no navegador de um celular já foi medido, com um teste que qualquer pessoa roda ([konclave-prove-poc](https://github.com/deegalabs/konclave-prove-poc)). A mediana de cada sessão (de três a cinco execuções) foi de 13 a 35 segundos num Galaxy S24 Ultra, cerca de 49 num Galaxy A72, e 132 num Galaxy A14 com o Firefox e de 268 a 279 com o Chrome. O mesmo teste já mede, com dados sintéticos, o trabalho de processador de procurar os pagamentos do cofre, e, num computador, como a prova cresce com o número de ações. Falta medir: a procura numa blockchain de verdade (com download e armazenamento), o crescimento da prova num celular, e a bateria. Depois: escrever o plano técnico para tirar a chave de visualização do coordenador, e ter uma revisão independente desse plano, publicada na íntegra. Esta etapa espera por um revisor de fora do time.',
      en:
        'Part of this step is done: making the proof for one small transaction (two actions) in a phone’s browser is measured, with a test anyone can run ([konclave-prove-poc](https://github.com/deegalabs/konclave-prove-poc)). The median of each session (three to five runs) was 13 to 35 seconds on a Galaxy S24 Ultra, about 49 on a Galaxy A72, and 132 on a Galaxy A14 with Firefox and 268 to 279 with Chrome. The same test already measures, on synthetic data, the processor work of finding the vault’s payments, and, on a computer, how the proof grows with the number of actions. Still to measure: finding payments on the real blockchain (with download and storage), how the proof grows on a phone, and battery. Then: write the technical plan for taking the viewing key off the coordinator, and have an independent review of that plan, published in full. This step waits on a reviewer from outside the team.',
    },
    refs: [issue(516)],
  },
  {
    id: 'backup-you-trust',
    n: 2,
    status: 'planned',
    title: { 'pt-BR': 'Um backup que você sabe que funciona', en: 'A backup you know works' },
    body: {
      'pt-BR':
        'Conferir o backup dentro do app, sem precisar importá-lo. Dizer com clareza o que uma restauração fez. E ajudar cada membro a guardar uma segunda cópia. Desde a versão 0.27.0, um aparelho cujo assento não se registrou depois de uma importação diz isso, com um botão Tentar de novo (#588).',
      en:
        'Check a backup inside the app, without importing it. Say plainly what a restore did. And help every member keep a second copy. Since release 0.27.0, a device whose seat did not register after an import says so, with a Try again button (#588).',
    },
    refs: [issue(583), issue(584), issue(588), issue(214), issue(309)],
  },
  {
    id: 'viewing-key-on-device',
    n: 3,
    status: 'planned',
    title: { 'pt-BR': 'A chave de visualização no aparelho', en: 'The viewing key on the device' },
    body: {
      'pt-BR':
        'Construir o que a etapa 1 desenhar: cofres novos cuja chave de visualização nasce no aparelho de um membro e nunca vai ao coordenador. O próprio aparelho procura os pagamentos do cofre na blockchain, monta cada transação e gera a prova dela.',
      en:
        'Build what step 1 designs: new vaults whose viewing key is created on a member’s device and never reaches the coordinator. The device itself finds the vault’s payments on the blockchain, builds each transaction and makes its proof.',
    },
    refs: [issue(516)],
  },
  {
    id: 'lost-seat',
    n: 4,
    status: 'planned',
    title: { 'pt-BR': 'Recuperar um assento perdido', en: 'Get a lost seat back' },
    body: {
      'pt-BR':
        'Num cofre com mais membros do que o quórum, quem perdeu o aparelho recupera o assento com a ajuda dos outros membros, sem mover os fundos, depois de os outros confirmarem quem está pedindo. Num cofre em que todos precisam assinar, isso não é possível.',
      en:
        'In a vault with more members than its quorum, a member who lost a device gets the seat back with the other members’ help, without moving the funds, once the others have confirmed who is asking. In a vault where everyone must sign, this is not possible.',
    },
    refs: [issue(58), issue(585), issue(593)],
  },
  {
    id: 'existing-vaults',
    n: 5,
    status: 'planned',
    title: { 'pt-BR': 'Cofres que já existem: a chave de visualização sai do coordenador', en: 'Existing vaults: the viewing key leaves the coordinator' },
    body: {
      'pt-BR':
        'Os cofres que já existem deixam de depender da cópia da chave de visualização no coordenador, sem mover fundos. O que aprendermos vira um guia para outros times da Zcash que guardam uma chave de visualização num servidor.',
      en:
        'Existing vaults stop depending on the coordinator’s copy of the viewing key, without moving funds. What we learn becomes a guide for other Zcash teams that keep a viewing key on a server.',
    },
    refs: [issue(406)],
  },
  {
    id: 'coordinator-reads-nothing',
    n: 6,
    status: 'planned',
    title: { 'pt-BR': 'Um coordenador que não lê nomes nem propostas', en: 'A coordinator that cannot read names or proposals' },
    body: {
      'pt-BR':
        'Selar os nomes dos membros e, depois que o aparelho montar as transações, também as propostas. E diminuir o que a sala de assinatura deixa o relay ver. O coordenador ainda vê o endereço do cofre, quantos membros ele tem e quantos precisam aprovar.',
      en:
        'Seal the members’ names and, once devices build the transactions, the proposals too. And cut down what the signing room lets the relay see. The coordinator still sees the vault’s address, how many members it has and how many must approve.',
    },
    refs: [issue(601), issue(476), issue(340)],
  },
  {
    id: 'change-members',
    n: 7,
    status: 'planned',
    title: { 'pt-BR': 'Trocar membros e o quórum', en: 'Change members and the quorum' },
    body: {
      'pt-BR':
        'Trocar quem está no cofre, ou o quórum. O caminho previsto era guiado: um cofre novo, com as pessoas certas, que recebe os fundos. Os fundos num cofre novo deste tipo provavelmente também serão congelados, então esse caminho não serve hoje. Mudar o próprio cofre, sem mover os fundos, fica para depois: a biblioteca da Foundation não oferece mudar o quórum de uma chave existente, e avisa que tirar um membro desse jeito deixa o cofre só tão seguro quanto cada grupo anterior de membros.',
      en:
        'Change who is in a vault, or its quorum. The planned way was guided: a new vault, with the right people, that receives the funds. Funds in a new vault of this kind will likely be frozen too, so that way does not serve today. Changing the vault itself, without moving funds, comes later: the Foundation’s library does not offer changing the quorum of an existing key, and it warns that removing a member that way leaves the vault only as safe as every earlier group of its members.',
    },
    refs: [issue(154), issue(251)],
  },
]

/** Work already mapped that has no place in the order yet. */
export const ROADMAP_LATER: Stage[] = [
  {
    id: 'deeper-treasury',
    status: 'later',
    title: { 'pt-BR': 'Tesouraria mais funda', en: 'A deeper treasury' },
    body: {
      'pt-BR':
        'Importar a folha por planilha, um livro que fecha com a cadeia, e uma agenda de destinatários do cofre.',
      en:
        'Import a payroll from a spreadsheet, a ledger that reconciles to the chain, and an address book for the vault.',
    },
    refs: [issue(247), issue(300), issue(305), issue(189), issue(245)],
  },
  {
    id: 'members-governance',
    status: 'later',
    title: { 'pt-BR': 'Membros e governança', en: 'Members and governance' },
    body: {
      'pt-BR':
        'Avisar quem precisa agir, um histórico completo no app, um limite de gasto sem o quórum inteiro, e assinar sem que todos estejam online ao mesmo tempo.',
      en:
        'Tell members when they need to act, a full history in the app, a spending allowance below the full quorum, and signing without everyone online at once.',
    },
    refs: [issue(151), issue(125), issue(250), issue(150)],
  },
  {
    id: 'reach',
    status: 'later',
    title: { 'pt-BR': 'Alcance', en: 'Reach' },
    body: {
      'pt-BR':
        'A versão desktop validada em cada sistema, uma rede de relays, nomes ZNS no destinatário, e votação de quem detém ZEC.',
      en:
        'The desktop version tested on each platform, a network of relays, ZNS names for recipients, and coinholder voting.',
    },
    refs: [issue(212), issue(213), issue(53), issue(54)],
  },
  {
    id: 'foundations',
    status: 'later',
    title: { 'pt-BR': 'Base e operação', en: 'Foundations and operations' },
    body: {
      'pt-BR':
        'Um ambiente de teste que já existe, separado do de produção (também na mainnet, com valores mínimos), e que ainda precisa saber falhar de propósito; entrega automática dos servidores; e o que precisa aguentar quando houver milhares de cofres.',
      en:
        'A test environment that already exists, separate from production (also on mainnet, with minimal amounts), and still has to learn to fail on purpose; automatic deploys for the servers; and what has to hold once there are thousands of vaults.',
    },
    refs: [issue(370), issue(141), issue(565)],
  },
]

/** Every list of stages, in page order. The tests and the sync script read them from here; a test holds the
 *  page's three blocks equal to it. */
export const ROADMAP_LISTS: Stage[][] = [ROADMAP_NOW, ROADMAP_STEPS, ROADMAP_LATER]
