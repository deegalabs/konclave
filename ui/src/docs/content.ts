// Bilingual content for the in-app documentation site (/docs). Kept as a local module,
// keyed by locale, so the docs respect the language toggle without inflating the global
// i18n dictionary. Content is drawn from the cleaned public docs (README, ARCHITECTURE,
// SUBMISSION) and stays honest about what is proven vs pending.

import { PROOF_TXS, proofOriginCounts } from '../proof-record'
import { DESKTOP_VERSION } from '../desktop-release'
import { ROADMAP_AS_OF, ROADMAP_LATER, ROADMAP_NOW, ROADMAP_STEPS, type Stage } from './roadmap'
import { REFS_AS_OF } from './roadmap-refs'
import { SEND_FROM_CHECKED, checkedOn } from './send-from'

export type Locale = 'pt-BR' | 'en'
export type L = { 'pt-BR': string; en: string }

// How many mainnet transactions the record holds, and how many came from each kind of vault.
// Read from the list the /proof screen renders, which a test holds to docs/PROOF.md. These docs
// stated the count in words of their own, and it stayed at eight while the record grew to
// nineteen. So the number is no longer written here: it is counted.
const PROOF_COUNT = PROOF_TXS.length
const PROOF_ORIGINS = proofOriginCounts()

export type Block =
  | { k: 'p'; t: L }
  | { k: 'h'; t: L }
  | { k: 'h3'; t: L }
  | { k: 'ul'; items: L[] }
  | { k: 'code'; t: string }
  | { k: 'note'; t: L }
  | { k: 'img'; src: string; alt: L }
  | { k: 'stages'; numbered: boolean; items: Stage[] }

export type Section = {
  id: string
  nav: L
  title: L
  lead: L
  blocks: Block[]
}

// How to leave a vault today, step by step. Written now and held from the help until it is cleared
// for publication: flip LEAVE_A_VAULT_PUBLISHED and the page joins the list after "Security", with
// nothing else to change. Step 3 is there because Max leaves room for the
// fee of a payment that spends one or two notes, and a vault that received several deposits needs a
// higher one; a dedicated "move everything out" action is planned to replace it.
export const LEAVE_A_VAULT_PUBLISHED = false

export const LEAVE_A_VAULT: Section = {
  id: 'leave-a-vault',
  nav: { 'pt-BR': 'Sair de um cofre', en: 'Leave a vault' },
  title: { 'pt-BR': 'Como tirar os fundos de um cofre hoje', en: 'How to move the funds out of a vault today' },
  lead: {
    'pt-BR': 'Um pagamento normal, aprovado pelo quórum como qualquer outro, para uma carteira blindada comum, de uma só assinatura. Mandá-los para outro cofre Konclave não adianta.',
    en: 'A normal payment, approved by the quorum like any other, to an ordinary single-signature shielded wallet. Moving them to another Konclave vault does not help.',
  },
  blocks: [
    { k: 'h', t: { 'pt-BR': 'Passo a passo', en: 'Step by step' } },
    {
      k: 'ul',
      items: [
        {
          'pt-BR': '**1. Pegue um endereço blindado.** Na carteira que vai receber, copie o endereço de recebimento blindado. Ele não pode ser o endereço de outro cofre.',
          en: '**1. Get a shielded address.** In the wallet that will receive the funds, copy its shielded receiving address. It must not be another vault\u2019s address.',
        },
        {
          'pt-BR': '**2. Libere o saldo.** Uma proposta aberta reserva parte do saldo. Recuse as que não vão ser pagas, ou espere que expirem (72 horas).',
          en: '**2. Free the balance.** An open proposal reserves part of the balance. Refuse the ones that will not be paid, or wait for them to expire (72 hours).',
        },
        {
          'pt-BR': '**3. Proponha o pagamento com Máx.** Em Propor pagamento, cole o endereço e toque em Máx. Se o coordenador recusar dizendo que o cofre tem X e o pagamento precisa de Y, diminua o valor em Y menos X e proponha de novo. Isso acontece quando o cofre recebeu vários depósitos: o pagamento gasta mais notas e a taxa de rede é maior do que a que o Máx reserva.',
          en: '**3. Propose the payment with Max.** In Propose payment, paste the address and tap Max. If the coordinator refuses it, saying the vault holds X and the payment needs Y, lower the amount by Y minus X and propose again. This happens when the vault received several deposits: the payment spends more notes, and the network fee is higher than the one Max leaves room for.',
        },
        {
          'pt-BR': '**4. Aprove, assine e envie.** Os membros aprovam até o quórum, os aparelhos assinam e alguém envia pela mesa, com a confirmação de sempre.',
          en: '**4. Approve, sign and send.** The members approve up to the quorum, their devices sign, and one member sends it from the desk, with the usual confirmation.',
        },
        {
          'pt-BR': '**5. Confira.** Quando a transação entrar num bloco, a carteira que recebeu mostra os fundos. Quando o envio é montado na taxa menor, parte do que foi reservado para a taxa fica no cofre como resto: 8,000 zatoshis (0.00008 ZEC) quando o envio gasta uma ou duas notas, e 4,000 a mais para cada nota além disso, ou seja 20,000 (0.0002 ZEC) para cinco. Todo envio é conferido na taxa antiga, que pede o valor mais pelo menos 10,000 zatoshis, então 8,000 zatoshis desse resto não podem ser retirados depois. Um resto maior pode sair num segundo pagamento, até sobrarem esses 8,000. Uma ação que tira tudo do cofre está planejada e ainda não existe (#1355).',
          en: '**5. Check.** Once the transaction is in a block, the receiving wallet shows the funds. Where the send is built at the lower fee, part of what was set aside for the fee stays in the vault as a remainder: 8,000 zatoshis (0.00008 ZEC) when the send spends one or two notes, and 4,000 more for each note after that, so 20,000 (0.0002 ZEC) for five. Every send is checked at the old fee, which needs the amount plus at least 10,000 zatoshis, so 8,000 zatoshis of that remainder cannot be moved out afterwards. A larger remainder can be sent out with a second payment, down to those 8,000. An action that moves everything out is planned and not built yet (#1355).',
        },
      ],
    },
  ],
}

export const SECTIONS: Section[] = [
  {
    id: 'introduction',
    nav: { 'pt-BR': 'Introdução', en: 'Introduction' },
    title: { 'pt-BR': 'O que é o Konclave', en: 'What Konclave is' },
    lead: {
      'pt-BR':
        'Cofres coletivos, privados e à prova de uma pessoa só, na Zcash, usando assinaturas de limiar (FROST). A criptografia de assinatura e de transação é do próprio ecossistema Zcash: as ferramentas FROST da Zcash Foundation e as bibliotecas e ferramentas da Zcash que montam e provam as transações. O Konclave é a **camada humana** por cima.',
      en:
        'Private, collective, single-person-proof fund vaults on Zcash, using threshold signatures (FROST). The signing and transaction cryptography is the Zcash ecosystem’s own: the Zcash Foundation’s FROST tools, and the Zcash libraries and tools that build and prove transactions. Konclave is the **human layer** on top.',
    },
    blocks: [
      { k: 'h', t: { 'pt-BR': 'O problema', en: 'The problem' } },
      {
        k: 'p',
        t: {
          'pt-BR':
            'Um grupo que guarda dinheiro junto enfrenta dois problemas inescapáveis. **Um:** se uma chave única é perdida ou roubada, o tesouro se vai. **Dois:** numa blockchain comum, todos veem os salários, os doadores e a estrutura inteira. Zcash e FROST resolvem ambos, criptograficamente, mas hoje só um criptógrafo consegue usá-los.',
          en:
            'A group that holds money together faces two problems it cannot escape. **One:** if a single key is lost or stolen, the treasury is gone. **Two:** on a normal blockchain, everyone can see the salaries, the donors, and the whole structure. Zcash and FROST solve both, cryptographically, but today only a cryptographer can use them.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'A solução', en: 'The solution' } },
      {
        k: 'p',
        t: {
          'pt-BR':
            'O Konclave divide a autoridade de gasto blindado de um cofre em **`t`-de-`n` shares FROST** entre os membros, por **Geração Distribuída de Chave (DKG)** real. A chave inteira **nunca é reconstituída**, nem na criação nem na assinatura, e cada share **fica selado no dispositivo do dono e só o deixa dentro do backup cifrado que o dono exporta**. Sobre isso vem a camada humana: propor, aprovar até o quórum, assinar, transmitir e prestar contas, em linguagem simples e com confirmação explícita antes de qualquer movimento.',
          en:
            'Konclave splits a vault’s shielded spend authority into **`t`-of-`n` FROST shares** across the members by real **Distributed Key Generation (DKG)**. The whole key is **never reconstituted**, at creation or at signing, and each share **is kept sealed on its owner’s device and leaves it only inside the encrypted backup its owner exports**. On top of that comes the human layer: propose, approve to a quorum, sign, broadcast, and account, in plain language with an explicit confirmation before anything moves.',
        },
      },
      {
        k: 'note',
        t: {
          'pt-BR':
            'A regra de design: **esconder a criptografia, expor a confiança.** Você nunca vê "FROST", "DKG" ou "SIGHASH"; você vê cofre, membros, aprovação, pagamento.',
          en:
            'The design rule: **hide the cryptography, expose the trust.** You never see "FROST", "DKG", or "SIGHASH"; you see vault, members, approval, payment.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Provado na mainnet', en: 'Proven on mainnet' } },
      {
        k: 'p',
        t: {
          'pt-BR':
            'Não é maquete. Um **pagamento por quórum 2-de-3**, proposto e aprovado no app, assinado por uma cerimônia FROST real e transmitido para a **mainnet da Zcash**. O cofre dele foi dividido por um trusted dealer, como os primeiros foram: a chave existiu inteira na criação. Os cofres que o app cria hoje nascem por DKG, e neles a chave nunca existe inteira. A transação:',
          en:
            'This is not a mock. A **2-of-3 quorum payment**, proposed and approved in the app, signed by a real FROST ceremony, and broadcast to **Zcash mainnet**. Its vault was split by a trusted dealer, as the first ones were: the whole key existed at creation. The vaults the app creates today are born by DKG, and in those the key is never whole. The transaction:',
        },
      },
      { k: 'code', t: 'txid 43433a109d3f2a078c0a9269ccb156392ade7a1f7ac1532981611eda1e59a572' },
    ],
  },
  {
    id: 'explore',
    nav: { 'pt-BR': 'Explorar', en: 'Explore' },
    title: { 'pt-BR': 'Explorar as superfícies vivas', en: 'Explore the live surfaces' },
    lead: {
      'pt-BR':
        'Tudo pra experimentar, num lugar só - o produto rodando, a prova na blockchain, o cofre entre dispositivos e o laboratório da criptografia.',
      en:
        'Everything to try, in one place - the product running, the on-chain proof, the cross-device vault, and the cryptography lab.',
    },
    blocks: [
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '[Abrir o cofre](#/vaults) - o produto rodando: pagamento, folha, aprovações e livro.',
            en: '[Open the vault](#/vaults) - the product running: payment, payroll, approvals and ledger.',
          },
          {
            'pt-BR': '[Comprovação na blockchain](#/proof) - confira você mesmo, no explorador público, as transações reais do Konclave na mainnet.',
            en: '[Proof on the blockchain](#/proof) - check for yourself, on the public explorer, Konclave’s real mainnet transactions.',
          },
          {
            'pt-BR': '[Seus cofres](#/vaults) - abra os cofres deste aparelho, ou importe um a partir de um backup, no celular ou no computador. A criação de cofres está fechada ([por quê](#/docs/security)). Nenhum servidor guarda o seu pedaço da chave.',
            en: '[Your vaults](#/vaults) - open the vaults on this device, or import one from a backup, from a phone or a computer. Creating new vaults is closed ([why](#/docs/security)). No server ever holds your part of the key.',
          },
          {
            'pt-BR': '[Laboratório](#/lab) - veja a criptografia acontecer: assinatura no navegador, e demonstrações de recuperação e herança num cofre descartável.',
            en: '[Laboratory](#/lab) - watch the cryptography happen: browser signing, plus demos of recovery and inheritance on a throwaway vault.',
          },
        ],
      },
    ],
  },
  {
    id: 'how-it-works',
    nav: { 'pt-BR': 'Como funciona', en: 'How it works' },
    title: { 'pt-BR': 'Como funciona', en: 'How it works' },
    lead: {
      'pt-BR': 'Da proposta ao livro contábil, sem que uma pessoa consiga mover os fundos sozinha.',
      en: 'From proposal to ledger, with no single person ever able to move the funds alone.',
    },
    blocks: [
      { k: 'h', t: { 'pt-BR': 'O fluxo', en: 'The flow' } },
      {
        k: 'code',
        t:
          'propose  ->  approve (quorum M-of-N, with expiry)  ->  sign (FROST,\nthe shares of any t members)  ->  broadcast (shielded)  ->  ledger\n                       the key is never reassembled',
      },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '**Pagamento por quórum:** proponha um pagamento, os membros aprovam e, no quórum, o cofre assina (FROST) e envia uma transação blindada (o pool Ironwood, desde o NU6.3). Um clique nunca move dinheiro.',
            en: '**Quorum payment:** propose a payment, members approve, and at quorum the vault signs (FROST) and sends a shielded transaction (the Ironwood pool, since NU6.3). One click never moves money.',
          },
          {
            'pt-BR': '**Folha privada:** digite os beneficiários na tabela, ou escolha da sua lista salva, numa única transação blindada com N saídas, aprovada **uma vez** (importar CSV por enquanto só funciona na versão local). Cada contracheque viaja num **memo cifrado**: quem está de fora e a blockchain não leem; o destinatário, os membros do cofre e o coordenador que monta o pagamento leem.',
            en: '**Private payroll:** type the beneficiaries in the table, or pick them from your saved list, into one shielded transaction with N outputs, approved **once** (importing a CSV works only in the local build for now). Each payslip rides in an **encrypted memo**: outsiders and the blockchain cannot read it; the recipient, the vault’s members and the coordinator that builds the payment can.',
          },
          {
            'pt-BR': '**Contabilidade:** um livro interno completo (quem propôs, quem aprovou, estados, datas) mais uma **exportação CSV itemizada** (uma folha de N vira N lançamentos). Transparente por dentro, privado por fora.',
            en: '**Accounting:** a full internal ledger (who proposed, who approved, states, dates) plus an **itemized CSV export** (a payroll of N becomes N line-items). Transparent inside, private outside.',
          },
        ],
      },
      { k: 'h', t: { 'pt-BR': 'Três camadas', en: 'Three layers' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Cada camada com um papel claro, e a criptografia **não é reimplementada**.',
          en: 'Each layer has a clear job, and the cryptography is **not reimplemented**.',
        },
      },
      {
        k: 'code',
        t:
          'Layer 3 . UI            Vite + React (vault, members, payment, payroll, proposal, ledger)\nLayer 2 . ORCHESTRATOR  Rust: state machine, validation (ZIP-317, addresses), payroll,\n                        sealed key custody, SQLite/SQLCipher store, the FROST-PCZT bridge\nLayer 1 . ENGINE        official Zcash tools:\n                        Zcash Foundation: frostd, frost-client, zcash-sign\n                        zcash (GitHub org): zcash-devtool, librustzcash',
      },
      { k: 'h', t: { 'pt-BR': 'Diagramas', en: 'Diagrams' } },
      { k: 'img', src: 'diagrams/system-overview.svg', alt: { 'pt-BR': 'Visão geral do sistema em três camadas', en: 'System overview in three layers' } },
      { k: 'img', src: 'diagrams/quorum-payment.svg', alt: { 'pt-BR': 'Fluxo do pagamento por quórum: propor, aprovar, assinar, transmitir', en: 'Quorum payment flow: propose, approve, sign, broadcast' } },
    ],
  },
  {
    id: 'using-it',
    nav: { 'pt-BR': 'Passo a passo', en: 'Step by step' },
    title: { 'pt-BR': 'Usando: passo a passo', en: 'Using it: step by step' },
    lead: {
      'pt-BR': 'O fluxo inteiro, na linguagem do próprio app: esconda a criptografia, exponha a confiança.',
      en: "The whole flow, in the app's own words: hide the cryptography, expose the trust.",
    },
    blocks: [
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '**1. Abra um cofre** (Seus cofres). A criação de cofres está fechada ([por quê](#/docs/security)); os que já existem continuam funcionando. Num cofre criado antes, o grupo escolheu quantos membros e quantos precisam aprovar, e o aparelho de cada membro gerou o seu pedaço da chave; a chave inteira nunca existe em lugar nenhum.',
            en: '**1. Open a vault** (Your vaults). Creating new vaults is closed ([why](#/docs/security)); the ones that exist keep working. When a vault was created, the group chose how many members and how many must approve, and each member’s device made its own part of the key; the whole key never exists anywhere.',
          },
          {
            'pt-BR': '**2. Financie o cofre** (`/receive`). Compartilhe o **endereço blindado** do cofre (u1…, com QR e link de cobrança ZIP-321) e receba ZEC.',
            en: "**2. Fund it** (`/receive`). Share the vault's **shielded address** (u1…, with a QR and a ZIP-321 payment link) and receive ZEC.",
          },
          {
            'pt-BR': '**3. Proponha um pagamento** (`/pay`). Informe o valor e o destinatário (escolha um beneficiário salvo ou cole um endereço). O Konclave valida o endereço e confere o saldo **antes** de criar qualquer coisa.',
            en: '**3. Propose a payment** (`/pay`). Enter an amount and a recipient (a saved beneficiary or a pasted address). Konclave validates the address and checks the balance *before* anything is created.',
          },
          {
            'pt-BR': '**4. Aprove por quórum** (`/proposals`). Cada membro revisa e aprova ou recusa. Nada se move até o número combinado de aprovações, e as propostas expiram.',
            en: '**4. Approve to quorum** (`/proposals`). Each member reviews and approves or refuses. Nothing moves until the agreed number of approvals is in, and proposals expire.',
          },
          {
            'pt-BR': '**5. Assine e envie.** No quórum, uma cerimônia FROST assina com as partes dos membros que apertam Assinar (quaisquer `t` deles, tenham aprovado ou não) e transmite uma única transação blindada (o pool Ironwood, desde o NU6.3). Um preview e uma confirmação explícita protegem o envio: um clique nunca move dinheiro, e a chave nunca é remontada.',
            en: '**5. Sign and send.** At quorum, a FROST ceremony signs with the shares of the members who press Sign (any `t` of them, whether or not they approved) and broadcasts one shielded transaction (the Ironwood pool, since NU6.3). A preview and an explicit confirmation guard the broadcast: one click never moves money, and the key is never reassembled.',
          },
          {
            'pt-BR': '**Pode estar na rede** (só no bridge local, `konclave serve`; o coordenador hospedado não mostra esse estado). Se um envio foi iniciado e este dispositivo não conseguiu fechar o registro dele, a proposta aparece como "Pode estar na rede" e o Enviar some: o pagamento pode já ter saído, e enviá-lo de novo o pagaria duas vezes. Aperte **Conferir a rede**. Isso só lê a rede e o registro, não envia nada: se o pagamento for encontrado, é marcado como enviado; se não puder mais ser minerado, o registro é encerrado e, se o pagamento ainda estiver no prazo, o Enviar volta, com a prévia e a confirmação de sempre. Enquanto isso, o valor continua reservado.',
            en: '**May be on the network** (only on the local bridge, `konclave serve`; the hosted coordinator does not show this state). If a send was started and this device could not close its record, the proposal reads "May be on the network" and Send is gone: the payment may already have left, and sending it again would pay it twice. Press **Check the network**. It only reads the network and the record and sends nothing: if the payment is found it is marked sent; if it can no longer be mined, the record is closed and, if the payment is still within its deadline, Send returns, with its usual preview and confirmation. Meanwhile the amount stays reserved.',
          },
          {
            'pt-BR': '**6. Folha de pagamento, opcional** (Folha). Digite os beneficiários na tabela, ou escolha da sua lista salva, numa única transação blindada com N saídas, aprovada **uma vez**. Importar CSV por enquanto só funciona na versão local. Cada contracheque vai num memo cifrado, que o destinatário, os membros do cofre e o coordenador leem, e ninguém de fora lê.',
            en: '**6. Payroll, optional** (Payroll). Type the beneficiaries in the table, or pick them from your saved list, into one shielded transaction with N outputs, approved **once**. Importing a CSV works only in the local build for now. Each payslip goes in an encrypted memo that the recipient, the vault’s members and the coordinator can read, and no outsider can.',
          },
          {
            'pt-BR': '**7. Contabilize** (`/ledger`). Cada ação entra no livro interno (quem propôs, quem aprovou, estados, datas), com exportação CSV itemizada para o contador.',
            en: '**7. Account** (`/ledger`). Every action lands in the internal ledger (who proposed, who approved, states, dates), with an itemized CSV export for the accountant.',
          },
        ],
      },
      {
        k: 'note',
        t: {
          'pt-BR': 'Não há dados de exemplo, e a criação de cofres está fechada: o fluxo só pode ser usado num cofre que já existe. As demonstrações do [Laboratório](#/lab) usam um cofre descartável.',
          en: 'There is no sample data, and creating new vaults is closed: the flow can only be used on a vault that already exists. The demos in the [Lab](#/lab) use a throwaway vault.',
        },
      },
    ],
  },
  // The first-day guide, in both languages: docs/FIRST_DAY.md is its English source in the repository,
  // and this section says the same thing (#1040, #1085). A claim changed there is changed here.
  {
    id: 'first-day',
    nav: { 'pt-BR': 'Seu primeiro dia', en: 'Your first day' },
    title: { 'pt-BR': 'Seu primeiro dia com um cofre', en: 'Your first day with a vault' },
    lead: {
      'pt-BR':
        'Para um grupo que acabou de criar um cofre, e para quem vai cuidar dele: o que fazer no primeiro dia, como o dinheiro entra, como um pagamento sai e o que fazer se algo parar de funcionar.',
      en:
        'For a group that has just created a vault, and for the treasurer who will run it: what to do on day one, how money comes in, how a payment goes out, and what to do if something stops working.',
    },
    blocks: [
      {
        k: 'note',
        t: {
          'pt-BR':
            'Comece pequeno: o Konclave roda na rede principal da Zcash, com ZEC de verdade. Ele não passou por auditoria independente, e, até a #567 ser resolvida, um pagamento que o grupo assina é tão seguro quanto o nosso coordenador hospedado. Não guarde valores significativos nele ainda. [O que dá para conferir, e o que está em aberto](#/docs/what-you-can-check).',
          en:
            'Start small: Konclave runs on the Zcash main network, with real ZEC. It has not been independently audited, and until #567 is fixed a payment the group signs is only as safe as our hosted coordinator. Do not keep significant funds in it yet. [What you can check, and what is open](#/docs/what-you-can-check).',
        },
      },
      { k: 'h', t: { 'pt-BR': '1. Antes de colocar dinheiro', en: '1. Before you put money in' } },
      { k: 'p', t: { 'pt-BR': 'Faça estas cinco coisas enquanto todos que criaram o cofre ainda estão juntos.', en: 'Do these five things while everyone who created the vault is still together.' } },
      {
        k: 'ul',
        items: [
          {
            'pt-BR':
              '**Compare a impressão do cofre.** Todo membro deve ver o mesmo código curto. Se o código de alguém for diferente, essa pessoa não está neste cofre. O código confirma que vocês estão no mesmo cofre, não quem é cada membro: confira também com cada pessoa que ela entrou, e que o cofre tem tantos membros quanto pessoas. O código fica de novo em **Ajustes**.',
            en:
              '**Compare the vault fingerprint.** Every member should see the same short code. If one person’s code differs, that person is not in this vault. The code confirms you are all in the same vault, not who each member is, so also check with each person that they joined, and that the vault has as many members as there are people. You can find the code again in **Settings**.',
          },
          {
            'pt-BR':
              '**Compare o código de leitura.** Antes de mostrar o endereço do cofre, o app mostra um **Código de leitura** em cinco grupos (na última tela da criação, no cartão do cofre e em Ajustes). Leiam os cinco grupos com os outros membros fora do app, por exemplo numa chamada. Se forem diferentes, não coloquem dinheiro neste cofre. Quando baterem, toquem em **Comparamos. Mostrar o endereço**.',
            en:
              '**Compare the viewing code.** Before it shows the vault’s address, the app shows a **Viewing code** in five groups (on the last creation screen, on the vault card and in Settings). Read all five groups with the other members, outside the app, for example on a call. If they differ, do not fund this vault. When they match, press **We compared it. Show the address**.',
          },
          {
            'pt-BR':
              '**Cada membro baixa o próprio backup.** Em Ajustes, exporte o arquivo de backup e guarde a frase-senha que o abre. Ninguém recupera uma frase-senha esquecida, nem nós. Nunca entregue o seu arquivo e a frase-senha a ninguém, nem a quem diga trabalhar no Konclave. Esse arquivo é a única cópia reserva da sua parte da chave: nada mais devolve o seu assento se o aparelho se perder ([Recuperação](#/docs/recovery)). **Nunca juntem os backups de todos num lugar só.** Quem reúne backups suficientes, com as frases-senha, para chegar ao número de aprovações do cofre consegue mover o dinheiro sozinho, que é justamente o que um cofre coletivo existe para impedir.',
            en:
              '**Each member downloads their own backup.** In Settings, export the backup file and keep the passphrase that opens it. Nobody can recover a forgotten passphrase, not even us. Never give your backup file and its passphrase to anyone, including someone who says they work on Konclave. That file is the only spare copy of your part of the key: nothing else restores your seat if your device is lost ([Recovery](#/docs/recovery)). **Never collect everyone’s backup in one place.** Whoever gathers enough backups, with their passphrases, to reach the vault’s number of approvals can move the funds alone, which is the one thing a shared vault exists to prevent.',
          },
          {
            'pt-BR':
              '**Confira se o cofre diz Privado.** A lista de cofres mostra o selo **Privado** ou **Aberto**. Um backup feito num cofre Privado leva o que é preciso para ver o dinheiro do cofre de novo (o endereço, a chave de visualização e o bloco de onde escanear), se o nosso coordenador respondeu quando o backup foi feito. Se o app disser que a sua cópia "restaura o seu assento, mas falta a chave de visualização do cofre", faça de novo em Ajustes quando o cofre mostrar o saldo. Um backup feito num cofre Aberto devolve o seu assento, não o cofre. Um cofre Aberto ainda não vira Privado no lugar (#406). Se o seu cofre diz Aberto, esta versão do app não consegue assinar um pagamento dele. Não coloque fundos nele. Se ele tiver fundos, escreva para security@deegalabs.com.',
            en:
              '**Check that the vault says Private.** The vault list shows a **Private** or **Open** badge. A backup made on a Private vault carries what is needed to see the vault’s money again (its address, its viewing key and the block to scan from), if our coordinator answered when the backup was made. If the app says your copy "restores your seat but is missing the vault’s viewing key", make it again from Settings once the vault shows its balance. A backup made on an Open vault brings back your seat, not the vault. An Open vault cannot become Private in place yet (#406). If your vault says Open, this version of the app cannot sign a payment from it. Do not add funds to it. If it holds funds, write to security@deegalabs.com.',
          },
          {
            'pt-BR':
              '**Anotem quem ocupa cada assento.** Cada membro assina com o próprio aparelho, e ninguém assina por outro. Saibam quem são os membros e como falar com eles, porque um pagamento precisa de vários deles ao mesmo tempo (seção 3).',
            en:
              '**Write down who holds which seat.** Each member signs with their own device, and no one can sign for someone else. Know who the members are and how to reach them, because a payment needs enough of them at the same time (section 3).',
          },
        ],
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            'Se alguém do grupo se sente à vontade com um terminal, dá para conferir que um backup está completo sem o Konclave: `node scripts/open-export.mjs <arquivo>` (precisa do Node.js e de uma cópia desse arquivo de script) pede a frase-senha e diz se a chave de visualização e o bloco de escaneamento estão dentro.',
          en:
            'If someone in the group is comfortable with a terminal, they can check that a backup is complete without Konclave: `node scripts/open-export.mjs <file>` (it needs Node.js and a copy of that one script file) asks for the passphrase and says whether the viewing key and the scan block are inside.',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            '**Sobre o número de aprovações.** Ao criar um cofre, o app sugeria 2 aprovações de 3 membros. Se o seu grupo escolheu tantas aprovações quanto membros (por exemplo 2 de 2), todo pagamento precisa de todos, e um membro que perde o aparelho sem backup trava o dinheiro para sempre. O app avisava disso na criação do cofre. Hoje não há como substituir um assento perdido nem mudar os membros de um cofre que já existe (#154).',
          en:
            '**About the number of approvals.** When a vault was created, the app suggested 2 approvals out of 3 members. If your group chose as many approvals as members (for example 2 of 2), every payment needs every member, so one member who loses their device and has no backup locks the funds for good. The app warned about it when the vault was created. Today there is no way to replace a lost seat or change the members of an existing vault (#154).',
        },
      },
      { k: 'h', t: { 'pt-BR': '2. Colocando ZEC', en: '2. Putting ZEC in' } },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': 'Abra **Receber**. Se o app mostrar antes um **Código de leitura**, compare como na seção 1. Depois a tela mostra o endereço do cofre (começa com `u1`), um QR code e um link de pagamento.',
            en: 'Open **Add funds**. If the app first shows a **Viewing code**, compare it as in section 1. Then the screen shows the vault’s address (it starts with `u1`), a QR code and a payment link.',
          },
          {
            'pt-BR': 'Envie ZEC para esse endereço de uma carteira Zcash blindada ([De onde enviar](#/docs/send-from) diz quais). Receber não precisa de aprovação nem de assinatura.',
            en: 'Send ZEC to that address from a shielded Zcash wallet ([Where to send from](#/docs/send-from) says which). Receiving needs no approval and no signature.',
          },
          {
            'pt-BR': 'O endereço é blindado: valores e partes ficam cifrados na rede. O dinheiro novo chega blindado, e o saldo aparece depois que o cofre sincroniza.',
            en: 'The address is shielded: amounts and parties are encrypted on the chain. New funds arrive shielded, and the balance appears after the vault syncs.',
          },
          {
            'pt-BR': 'A linha acima do QR diz até onde o dinheiro chegou: confirmando, com quantas das 10 confirmações de que um depósito precisa, e depois confirmado. Um depósito aparece na lista **Histórico do cofre** só depois de entrar num bloco, o que pode levar alguns minutos, e pode ser gasto 10 confirmações depois.',
            en: 'The line above the QR says how far money coming in has got: confirming, with how many of the 10 confirmations a deposit needs it has, then confirmed. A deposit shows in the **Vault history** list only once it is in a block, which can take a few minutes, and it can be spent 10 confirmations later.',
          },
        ],
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            'Tenha em mente quem lê os livros do cofre: os membros e também o nosso coordenador hospedado, que guarda a chave de visualização do cofre e vê o saldo, os pagamentos, os valores, os memos e os nomes dos membros. Num cofre Privado, estranhos e a rede não veem; quem tem o link do cofre ainda vê os endereços, quantos membros ele tem e quantos precisam aprovar. Num cofre Aberto, quem tem o link lê os livros pelo nosso coordenador.',
          en:
            'Keep in mind who can read the vault’s books: the members, and also our hosted coordinator, which holds the vault’s viewing key and can see the balance, the payments, the amounts, the memos and the members’ names. On a Private vault, outsiders and the chain cannot; anyone with the vault’s link still sees its addresses, how many members it has and how many must approve. On an Open vault, anyone with the link can read its books through our coordinator.',
        },
      },
      { k: 'h', t: { 'pt-BR': '3. Pagando juntos', en: '3. Paying together' } },
      { k: 'p', t: { 'pt-BR': 'Um pagamento passa por quatro etapas, e o dinheiro só se move na última.', en: 'A payment goes through four steps, and money moves only at the last one.' } },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '**Propor.** Um membro informa o valor e o destinatário (uma pessoa salva ou um endereço colado). O endereço e o saldo são conferidos antes de a proposta existir.',
            en: '**Propose.** A member enters the amount and the recipient (a saved person or a pasted address). The address and the balance are checked before the proposal exists.',
          },
          {
            'pt-BR': '**Aprovar.** Os membros aprovam ou recusam. Nada se move até chegar o número de aprovações do cofre. Uma proposta que espera demais expira (72 horas) e não pode mais ser enviada.',
            en: '**Approve.** Members approve or refuse. Nothing moves until the vault’s number of approvals is reached. A proposal that waits too long expires (72 hours) and can no longer be sent.',
          },
          {
            'pt-BR': '**Assinar.** Depois de aprovado, os membros abrem o pagamento e tocam em **Assinar com minha parte**. O pagamento sai quando tantos membros quanto o número de aprovações do cofre assinaram. Qualquer membro pode assinar, inclusive quem não aprovou.',
            en: '**Sign.** Once approved, members open the payment and press **Sign with my share**. The payment goes out when as many members as the vault’s number of approvals have signed. Any member can sign, including one who did not approve it.',
          },
          {
            'pt-BR': '**Enviado.** Sai uma transação blindada, com uma prévia e uma confirmação explícita antes. Um clique nunca move dinheiro.',
            en: '**Sent.** One shielded transaction goes out, with a preview and an explicit confirmation first. One click never moves money.',
          },
        ],
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            'Cada pagamento paga uma pequena taxa da rede. O app mostra uma estimativa antes de você aprovar e de novo quando você confirma a assinatura. Depois que a assinatura começa, o painel de assinatura mostra a taxa exata, lida da transação.',
          en:
            'Each payment pays a small network fee. The app shows an estimate before you approve and again when you confirm signing. Once signing starts, the signing panel shows the exact fee, read from the transaction.',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            '**Combinem uma hora para assinar.** As assinaturas levam segundos quando os membros que assinam estão online, e o envio inteiro leva alguns minutos, a maior parte montando a transação. Então os membros que vão assinar devem estar com o app aberto ao mesmo tempo. Uma chamada curta ou uma mensagem ("assinando o aluguel agora") basta.',
          en:
            '**Agree on a time to sign.** The signatures take seconds once the members who sign are online, and the whole send takes a few minutes, most of it building the transaction. So the members who will sign should have the app open at the same time. A short call or a message ("signing the rent now") is enough.',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            '**Folha de pagamento.** Várias pessoas podem ser pagas numa transação, aprovada uma vez. Na web, por enquanto, são umas 4 a 5 linhas por folha, menos quando o saldo do cofre é feito de muitos depósitos pequenos (#821).',
          en:
            '**Payroll.** Several people can be paid in one transaction, approved once. On the web this is about 4 to 5 lines per payroll for now, fewer when the vault’s balance is made of many small deposits (#821).',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR': '**Teste primeiro.** Antes de colocar mais, envie um pagamento pequeno, por exemplo para a carteira de um dos membros: proponha, aprove, assine e confira que chegou.',
          en: '**Test first.** Before you put in more, send a small payment, for example to one member’s own wallet: propose it, approve it, sign it, and check that it arrives.',
        },
      },
      { k: 'h', t: { 'pt-BR': '4. Se algo der errado', en: '4. If something goes wrong' } },
      {
        k: 'p',
        t: {
          'pt-BR':
            '**Um membro perde o aparelho.** Num aparelho novo, abra o Konclave, importe o arquivo de backup e digite a frase-senha dele. O membro recupera o assento e pode aprovar e assinar de novo, desde que o cofre ainda exista no nosso coordenador ([Restaurar](#/docs/restore)). Sem o backup, esse assento se perde. Num cofre em que nem todo membro precisa assinar (por exemplo 2 de 3), os outros continuam aprovando e assinando enquanto isso.',
          en:
            '**A member loses their device.** On a new device, open Konclave, import the backup file and enter its passphrase. The member gets their seat back and can approve and sign again, as long as the vault still exists on our coordinator ([Restore](#/docs/restore)). Without the backup, that seat is gone. In a vault where not every member must sign (for example 2 of 3), the others can keep approving and signing meanwhile.',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            '**O nosso coordenador para de responder.** O dinheiro fica na rede e a chave de cada membro fica no próprio aparelho: nenhum dos dois depende do coordenador. O que depende dele é o uso do dia a dia. Ele lê o saldo e os livros do cofre, recebe as propostas e os votos, e monta e envia cada pagamento, então enquanto ele está fora o grupo espera. As propostas ficam guardadas no disco do coordenador, não na memória dele.',
          en:
            '**Our coordinator stops answering.** The money stays on the chain and each member’s key stays on their own device: neither depends on the coordinator. What depends on it is everyday use. It reads the vault’s balance and books, receives the proposals and votes, and builds and sends each payment, so while it is down the group waits. The proposals are kept on the coordinator’s disk, not in its memory.',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            '**Todo serviço do Konclave some de vez.** Em resumo: a sua chave continua sua, e com os backups de um cofre Privado o grupo ainda consegue ver o dinheiro, com uma ferramenta técnica (conferida contra o código, ainda não ensaiada), mas hoje não consegue enviar sem um coordenador, porque falta construir uma ferramenta (#613). O passo a passo está no [guia "If every service disappears" (em inglês)](https://github.com/deegalabs/konclave/blob/main/docs/IF_EVERY_SERVICE_DISAPPEARS.md).',
          en:
            '**Every Konclave service is gone for good.** In short: your key stays yours, and with the backups of a Private vault the group can still see its money, with a technical tool (checked against the code, not yet rehearsed), but today it cannot send without a coordinator, because one tool is not built yet (#613). The steps are in the ["If every service disappears" guide](https://github.com/deegalabs/konclave/blob/main/docs/IF_EVERY_SERVICE_DISAPPEARS.md).',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            'Para ir além: [Backup](#/docs/backup), [Recuperação](#/docs/recovery), [Segurança](#/docs/security) e o [guia completo (em inglês)](https://github.com/deegalabs/konclave/blob/main/docs/GUIDE.md), com cada caso de uso passo a passo.',
          en:
            'To read more: [Backup](#/docs/backup), [Recovery](#/docs/recovery), [Security](#/docs/security) and the [complete guide](https://github.com/deegalabs/konclave/blob/main/docs/GUIDE.md), every use case step by step.',
        },
      },
    ],
  },
  {
    // #310: the wallets that send to a vault, dated. A list like this goes stale, so it lives here,
    // where it can be corrected without touching a screen, and says when it was checked
    // (`SEND_FROM_CHECKED`). Receive links to it. No exchange is named: which exchanges withdraw
    // shielded changes too often to keep, and the two-step fallback is true for every one of them.
    id: 'send-from',
    nav: { 'pt-BR': 'De onde enviar', en: 'Where to send from' },
    title: { 'pt-BR': 'De onde dá para enviar ZEC ao cofre', en: 'Where you can send ZEC to the vault from' },
    lead: {
      'pt-BR': 'O cofre só recebe ZEC blindado, no endereço que começa com `u1`. Esta página diz de quais carteiras dá para enviar, e quando a lista foi conferida.',
      en: 'The vault only receives shielded ZEC, at the address that starts with `u1`. This page says which wallets can send to it, and when the list was checked.',
    },
    blocks: [
      { k: 'h', t: { 'pt-BR': 'Carteiras que enviam para o cofre', en: 'Wallets that send to the vault' } },
      {
        k: 'ul',
        items: [
          { 'pt-BR': '**Zodl** (Android e iOS), antes chamada Zashi.', en: '**Zodl** (Android and iOS), formerly Zashi.' },
          { 'pt-BR': '**Zingo** (Android e iOS).', en: '**Zingo** (Android and iOS).' },
          { 'pt-BR': '**Zkool** (computador e celular), a sucessora da Ywallet.', en: '**Zkool** (desktop and mobile), the successor to Ywallet.' },
        ],
      },
      {
        k: 'note',
        t: {
          'pt-BR': `Lista conferida em ${checkedOn(SEND_FROM_CHECKED, 'pt-BR')}, nas notas de versão de cada carteira, depois da atualização da rede Zcash de 17 de dezembro de 2026. Use a versão mais recente da carteira. Uma carteira que não está aqui pode funcionar, e uma que está pode mudar: antes de um valor grande, envie um valor pequeno e confira que ele chegou.`,
          en: `List checked on ${checkedOn(SEND_FROM_CHECKED, 'en')}, against each wallet's release notes, after the Zcash network upgrade of December 17, 2026. Use the wallet's latest version. A wallet not listed here may work, and one that is listed may change: before a large amount, send a small one and check that it arrived.`,
        },
      },
      { k: 'h', t: { 'pt-BR': 'Carteiras que não enviam mais', en: 'Wallets that no longer send' } },
      {
        k: 'ul',
        items: [
          { 'pt-BR': 'A Ywallet não foi atualizada para a rede atual. Quem a usava pode passar para a Zkool, do mesmo desenvolvedor.', en: 'Ywallet was not updated for the current network. Its users can move to Zkool, by the same developer.' },
          { 'pt-BR': 'A Nighthawk deixou de enviar ZEC.', en: 'Nighthawk no longer sends ZEC.' },
        ],
      },
      { k: 'h', t: { 'pt-BR': 'Corretoras', en: 'Exchanges' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'A maioria das corretoras só envia ZEC transparente, e muitas recusam um endereço blindado no formulário de saque.',
          en: 'Most exchanges send only transparent ZEC, and many refuse a shielded address in their withdrawal form.',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR': 'Vindo de uma corretora: envie primeiro para a sua carteira blindada e de lá para o cofre. A corretora nunca fica sabendo o endereço do cofre.',
          en: 'Coming from an exchange: send to your own shielded wallet first, then from there to the vault. The exchange never learns the vault’s address.',
        },
      },
    ],
  },
  {
    id: 'use-cases',
    nav: { 'pt-BR': 'Casos de uso', en: 'Use cases' },
    title: { 'pt-BR': 'Casos de uso', en: 'Use cases' },
    lead: {
      'pt-BR': 'Tudo que dá para fazer, tela por tela, com a garantia de cada um.',
      en: "Everything you can do, screen by screen, with each one's guarantee.",
    },
    blocks: [
      { k: 'h', t: { 'pt-BR': 'No dia a dia', en: 'Everyday' } },
      {
        k: 'ul',
        items: [
          { 'pt-BR': '**Abrir um cofre** (Seus cofres) - membros + quórum; a chave nasceu por DKG, nunca inteira. A criação de cofres está fechada.', en: '**Open a vault** (Your vaults) - members + quorum; the key was born by DKG, never whole. Creating new vaults is closed.' },
          { 'pt-BR': '**Receber** (`/receive`) - endereço blindado (u1…) + QR + link ZIP-321; receber não precisa de chave.', en: '**Receive** (`/receive`) - shielded address (u1…) + QR + a ZIP-321 link; receiving needs no key.' },
          { 'pt-BR': '**Propor pagamento** (`/pay`) - valor + destino; endereço e saldo validados antes de criar.', en: '**Propose a payment** (`/pay`) - amount + recipient; address and balance validated up front.' },
          { 'pt-BR': '**Aprovar/recusar** (`/proposals`) - quórum real; nada move sem as aprovações, e as propostas expiram. A aprovação ainda não fica presa ao conteúdo exato da proposta (#567).', en: '**Approve/refuse** (`/proposals`) - real quorum; nothing moves without the approvals, and proposals expire. An approval is not yet tied to the exact content of the proposal (#567).' },
          { 'pt-BR': '**Assinar e enviar** - cerimônia FROST com as partes de quaisquer `t` membros, depois que a proposta chegou ao quórum; preview + confirmação; a chave nunca é remontada.', en: "**Sign & send** - a FROST ceremony with the shares of any `t` members, once the proposal reached its quorum; preview + confirm; the key is never reassembled." },
          { 'pt-BR': '**Folha privada** (`/payroll`) - N beneficiários numa única transação blindada, aprovada uma vez, cada holerite num memo cifrado (CSV só na versão local).', en: '**Private payroll** (`/payroll`) - N beneficiaries in one shielded transaction, approved once, each payslip in an encrypted memo (CSV import in the local build only).' },
          { 'pt-BR': '**Livro/contas** (`/ledger`) - livro interno completo + exportação CSV itemizada (folha de N vira N linhas).', en: '**Ledger/accounting** (`/ledger`) - a full internal book + itemized CSV export (payroll of N becomes N rows).' },
        ],
      },
      { k: 'h', t: { 'pt-BR': 'Além do básico', en: 'Beyond the basics' } },
      {
        k: 'ul',
        items: [
          { 'pt-BR': '**Cofre entre dispositivos** (Seus cofres) - assinar com o celular e o computador por um relay cego; nenhum servidor guarda o seu pedaço da chave.', en: '**Vault across devices** (Your vaults) - sign with phone and computer over a blind relay; no server holds your part of the key.' },
          { 'pt-BR': '**Recuperação de membro, só demonstração** (`/recovery`) - mostra como um quórum poderia reconstruir o pedaço da chave de quem perdeu o aparelho, num cofre descartável criado no seu navegador. Ainda não dá para rodar no seu cofre (#58).', en: "**Member recovery, demo only** (`/recovery`) - shows how a quorum could rebuild a lost member's part of the key, on a throwaway vault made in your browser. It cannot be run on your own vault yet (#58)." },
          { 'pt-BR': '**Herança, só demonstração** (`/inheritance`) - uma simulação da regra que liberaria um cofre para um herdeiro. Não está ligada a cofres reais (#58).', en: '**Inheritance, demo only** (`/inheritance`) - a simulation of the rule that would release a vault to an heir. Not connected to real vaults (#58).' },
          { 'pt-BR': '**Assinar no navegador** (`/signer`) - uma cerimônia FROST 2-de-3 inteira em WebAssembly.', en: '**Sign in the browser** (`/signer`) - a full 2-of-3 FROST ceremony entirely in WebAssembly.' },
          { 'pt-BR': '**Signatários** (`/members`) e **beneficiários** (`/people`) - quem assina e quem recebe.', en: '**Signers** (`/members`) and **beneficiaries** (`/people`) - who signs and who gets paid.' },
        ],
      },
      {
        k: 'note',
        t: {
          'pt-BR': 'Catálogo detalhado (ator, pré-condição, fluxo, limites honestos) no [guia completo](https://github.com/deegalabs/konclave/blob/main/docs/GUIDE.md).',
          en: 'The detailed catalog (actor, precondition, flow, honest limits) is in the [complete guide](https://github.com/deegalabs/konclave/blob/main/docs/GUIDE.md).',
        },
      },
    ],
  },
  {
    id: 'under-the-hood',
    nav: { 'pt-BR': 'Por dentro', en: 'Under the hood' },
    title: { 'pt-BR': 'Por dentro: estados, processos e dicas', en: 'Under the hood: states, processes & tips' },
    lead: {
      'pt-BR': 'A máquina de estados das propostas e os processos-chave que a sustentam.',
      en: 'The proposal state machine and the key processes behind it.',
    },
    blocks: [
      { k: 'h', t: { 'pt-BR': 'Ciclo de vida da proposta', en: 'Proposal lifecycle' } },
      { k: 'img', src: 'diagrams/proposal-states.svg', alt: { 'pt-BR': 'Máquina de estados da proposta: rascunho, aguardando, pronta, enviada, confirmada, e os terminais', en: 'Proposal state machine: draft, awaiting, ready, sent, confirmed, and the terminal states' } },
      { k: 'p', t: { 'pt-BR': '9 estados, transições guardadas pelos métodos da própria proposta, com uma exceção: um pagamento achado minerado é gravado como enviado se estava pronto, invalidado ou expirado. `Superseded` (invalidada) é o único que não vem dos métodos da proposta - é aplicado pela reconciliação quando a cadeia não pode mais financiar a reserva.', en: "9 states, transitions guarded by the proposal's own methods, with one exception: a payment found mined is recorded as sent if it read ready, superseded or expired. `Superseded` is the only one not reachable from the proposal's own methods - reconciliation applies it when the chain can no longer fund the reservation." } },
      { k: 'h', t: { 'pt-BR': 'Processos-chave', en: 'Key processes' } },
      {
        k: 'ul',
        items: [
          { 'pt-BR': '**Bridge FROST↔PCZT** - o FROST assina um *sighash*; o gasto vive numa *PCZT*. O `konclave-signer` extrai o sighash + randomizers e injeta as assinaturas de volta, verificando cada uma.', en: '**FROST↔PCZT bridge** - FROST signs a *sighash*; the spend lives in a *PCZT*. `konclave-signer` extracts the sighash + randomizers and injects the signatures back, verifying each.' },
          { 'pt-BR': '**Custódia selada** - a parte nunca é guardada em claro. Na versão local ela é selada com XChaCha20-Poly1305 e só é aberta durante uma cerimônia, num arquivo temporário privado que é apagado em seguida (em tmpfs, isto é, na memória, quando o sistema tem um). No navegador e no app de mesa ela fica cifrada com AES-256-GCM sob a sua frase-senha e só é decifrada na memória.', en: '**Sealed custody** - a share is never stored in the clear. In the local build it is sealed with XChaCha20-Poly1305 and opened only for the length of a ceremony, into a private temporary file that is deleted afterwards (in tmpfs, that is in memory, where the system has one). In the browser and in the desktop app it is stored encrypted with AES-256-GCM under your passphrase and decrypted only in memory.' },
          { 'pt-BR': '**Relay cego** - carrega pacotes públicos de DKG e mensagens cifradas. Um pedido de assinatura vai cifrado para os aparelhos dos membros depois que todos eles registram uma chave pública própria; antes disso ele passa pelo relay sem selo.', en: '**Blind relay** - carries public DKG packages and encrypted messages. A signing request is encrypted to the members’ devices once every one of them has registered a public key of its own; before that it crosses the relay unsealed.' },
          { 'pt-BR': '**Reconciliação** - motor puro "a cadeia manda": promove Enviada para Confirmada pelos txids minerados e invalida reservas que a cadeia não financia mais. No bridge local (`konclave serve`), um pagamento cujo envio está registrado e ainda não foi concluído fica retido (nunca é invalidado), e um que a carteira do envio mostra minerado é gravado como enviado antes.', en: '**Reconciliation** - a pure "on-chain wins" engine: promotes Sent to Confirmed by mined txids and invalidates reservations the chain can no longer fund. On the local bridge (`konclave serve`), a payment whose send is on record and not settled is held (never invalidated), and one the send\'s wallet shows mined is recorded as sent first.' },
        ],
      },
      { k: 'h', t: { 'pt-BR': 'Dicas', en: 'Tips' } },
      {
        k: 'ul',
        items: [
          { 'pt-BR': '**Blindado antigo (Sapling) ≠ blindado atual** - um destino só-Sapling pode travar fundos; o app decodifica o endereço e bloqueia com um aviso claro.', en: '**Older shielded (Sapling) ≠ current shielded** - a Sapling-only destination can lock funds; the app decodes the address and blocks it with a clear warning.' },
          { 'pt-BR': '**Memo só vai para destino blindado** - destinos transparentes (públicos) não levam memo, e o pagamento é marcado como público na cadeia.', en: '**Memos need a shielded destination** - transparent (public) destinations carry no memo, and the payment is flagged public on-chain.' },
          { 'pt-BR': '**Faça o dry-run (só na versão local)** - o envio local tem um ensaio que roda a cerimônia inteira e para *antes* de transmitir. O app web não tem ensaio: as proteções dele são o preview, a confirmação explícita e a aprovação de um quórum. O que a tela de assinatura mostra é o que o seu aparelho leu da própria transação.', en: '**Dry-run first (local build only)** - the local send path has a rehearsal that runs the whole ceremony and stops *before* broadcast. The web app has no rehearsal: its safeguards are the preview, the explicit confirmation and a quorum’s approval. What the signing screen shows is what your device read from the transaction itself.' },
          { 'pt-BR': '**Um envio leva alguns minutos quando os signatários estão on-line** - no web cada signatário abre o pagamento e toca em "Assinar com minha parte" (o último toca em "Assinar e enviar") e deixa a tela aberta enquanto o cofre monta, prova e transmite; na versão local o `frostd` sobe na hora e a cerimônia leva de 30 a 60 s.', en: '**A send takes a few minutes once the signers are online** - on the web each signer opens the payment and presses "Sign with my share" (the last one presses "Sign and send"), then keeps the screen open while the vault builds, proves and broadcasts; in the local build `frostd` starts fresh and the ceremony takes 30-60s.' },
        ],
      },
    ],
  },
  {
    id: 'multi-device',
    nav: { 'pt-BR': 'Multi-dispositivo', en: 'Multi-device' },
    title: { 'pt-BR': 'FROST multi-dispositivo no navegador', en: 'Multi-device FROST in the browser' },
    lead: {
      'pt-BR': 'A resposta para "dá pra usar no meu celular?": a pilha de limiar inteira roda no navegador, ao vivo pela internet, sem servidor algum guardar o pedaço da chave de ninguém.',
      en: 'The answer to "can I just use it on my phone?": the whole threshold stack runs in the browser, live over the internet, with no server ever holding anyone’s part of the key.',
    },
    blocks: [
      {
        k: 'note',
        t: {
          'pt-BR': '**Experimente ao vivo:** a [assinatura FROST no navegador](#/signer), as demonstrações de [recuperação social](#/recovery) e de [herança](#/inheritance) num cofre descartável, e [confira nossos txids na mainnet](#/proof).',
          en: '**Try it live:** the [browser FROST signer](#/signer), the [social recovery](#/recovery) and [inheritance](#/inheritance) demos on a throwaway vault, and [verify our mainnet txids](#/proof).',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            'O crate `konclave-wasm` compila FROST rerandomized-redpallas (Orchard) para WebAssembly. Duas abas de navegador **criaram um cofre por DKG real** e depois **assinaram juntas** uma transação real, cada uma guardando só o próprio share, através de um **relay cego hospedado** (`relay-server`, na Railway) que não guarda chave nenhuma e carrega material público ou cifrado; o pedido de assinatura de um pagamento passa por ele sem selo até todos os membros destravarem o cofre no próprio aparelho. Foi provado primeiro com duas abas numa máquina, depois entre máquinas físicas separadas pela internet e a partir de um celular (veja [/proof](#/proof)).',
          en:
            'The `konclave-wasm` crate compiles rerandomized-redpallas (Orchard) FROST to WebAssembly. Two browser tabs **created one vault by a real DKG** and then **signed a real transaction together**, each keeping only its own share, through a **hosted blind relay** (`relay-server`, on Railway) that holds no key and carries public or encrypted messages; a payment’s signing request crosses it unsealed until every member has unlocked the vault on their device. It was first proven with two tabs on one machine, then across separate physical machines over the internet and from a phone (see [/proof](#/proof)).',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            'O único pedaço secreto do DKG (os pacotes da rodada 2) é **lacrado ponta a ponta** (X25519, HKDF-SHA256, XChaCha20-Poly1305), então o relay não consegue lê-lo. A criação de cofres está fechada; quando estava aberta, um aparelho criava o cofre e mostrava um convite (link ou código), o outro entrava com ele e com o PIN, todos conferiam o mesmo código curto, e juntos rodavam um DKG real. Os cofres que já existem seguem assinando como quórum.',
          en:
            'The one secret piece of the DKG (the round-2 packages) is **sealed end-to-end** (X25519, HKDF-SHA256, XChaCha20-Poly1305), so the relay cannot read it. Creating new vaults is closed; while it was open, one device created the vault and showed an invite (a link or a code), the other joined with it and the PIN, everyone checked the same short code, and together they ran a real DKG. Vaults that already exist still sign as a quorum.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Recuperação e herança: o que é provado, o que não está ligado', en: 'Recovery and inheritance: what is proven, what is not wired' } },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '**Recuperação social, ainda fora do produto:** a criptografia que deixa um quórum reconstruir o pedaço da chave de um membro sem expor a chave é real e testada, e dá para vê-la num cofre descartável no Laboratório. Ela ainda não está ligada a cofres reais (#58). Hoje, um assento perdido só volta pela exportação do próprio membro.',
            en: '**Social recovery, not yet in the product:** the cryptography that lets a quorum rebuild a lost member’s part of the key without exposing the key is real and tested, and you can watch it on a throwaway vault in the Laboratory. It is not connected to real vaults yet (#58). Today, a lost seat comes back only from that member’s own export.',
          },
          {
            'pt-BR': '**Herança, só o desenho:** a ideia é o quórum poder liberar o cofre para um herdeiro nomeado quando o dono para de dar sinal de vida. Hoje só a regra de decisão existe e é testada; nada é salvo, nenhum cofre é armado, e a página do Laboratório é uma simulação (#58).',
            en: '**Inheritance, design only:** the intended design lets the quorum release the vault to a named heir when the owner stops checking in. Today only the decision rule is built and tested; nothing is saved, no vault is armed, and the page in the Laboratory is a simulation (#58).',
          },
        ],
      },
      {
        k: 'note',
        t: {
          'pt-BR': 'Dois caminhos, não confundir. Uma proposta é assinada no painel de assinatura dela, no app, sob o alpha da transação. A página avulsa **`/net`**, com um coordenador, lista as propostas prontas para assinar, que ela abre no app; não as assina. O primeiro broadcast assinado no navegador foi o txid `3022420a…`, com **duas abas numa máquina só**. O broadcast entre **dispositivos separados** deixou de ser marco em aberto: aconteceu em 25/08 entre máquinas físicas diferentes, pela internet (`aec83baf…`, bloco 3.460.285). O **multi-nota ao vivo** continua só testado em unidade. O **`/signer`** é uma **demonstração**: assina o sighash real de uma tx de exemplo (`aab00f90…`) para mostrar a mecânica, mas essa PCZT é de outro cofre, então **não é transmitível**.',
          en: 'Two paths, not to be conflated. A proposal is signed from its own signing panel in the app, under the transaction’s alpha. The standalone **`/net`** page, with a coordinator, lists the proposals ready to sign, which it opens in the app; it does not sign them. The first browser-signed broadcast was txid `3022420a…`, with **two tabs on one machine**. A broadcast across **separate devices** is no longer the open milestone: it happened on 2026-08-25 between different physical machines over the internet (`aec83baf…`, block 3,460,285). **Live multi-note** is still only unit-tested. **`/signer`** is a **demo**: it signs the real sighash of a sample tx (`aab00f90…`) to show the mechanics, but that PCZT belongs to another vault, so it is **not broadcastable**.',
        },
      },
      { k: 'img', src: 'diagrams/multi-device.svg', alt: { 'pt-BR': 'Fluxo multi-dispositivo pelo relay cego: DKG e assinatura entre abas', en: 'Multi-device flow over the blind relay: DKG and signing across tabs' } },
    ],
  },
  {
    id: 'coordination',
    nav: { 'pt-BR': 'Coordenação', en: 'Coordination' },
    title: { 'pt-BR': 'Modos de coordenação', en: 'Coordination modes' },
    lead: {
      'pt-BR':
        'No app web as aprovações são coordenadas pelo coordenador hospedado do Konclave. O app de mesa, ainda não validado em hardware real, oferece outros modos: o local ainda não funciona nele (#212), e o seu próprio coordenador provavelmente está bloqueado (#612). Em qualquer modo o coordenador nunca recebe um pedaço da chave e não move fundos sem as assinaturas do quórum, mas ele vê os pagamentos do cofre.',
      en:
        'In the web app the approvals are coordinated by Konclave’s hosted coordinator. The desktop app, still unvalidated on real hardware, offers other modes: the local one does not work there yet (#212), and your own coordinator is most likely blocked (#612). In every mode the coordinator never receives a part of the key and cannot move funds without the quorum’s signatures, but it does see the vault’s payments.',
    },
    blocks: [
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '**Nosso coordenador hospedado** - o padrão, e o único no app web. Ele guarda a chave de visualização do cofre, constrói, prova e transmite a transação enquanto os aparelhos assinam pelo relay cego. Nunca recebe o pedaço da chave de ninguém.',
            en: '**Our hosted coordinator** - the default, and the only one in the web app. It holds the vault’s viewing key and builds, proves and broadcasts the transaction while the devices sign over the blind relay. It never receives anyone’s part of the key.',
          },
          {
            'pt-BR': '**Seu próprio coordenador (app de mesa)** - aponte para um coordenador que você mesmo hospeda (uma URL nos Ajustes). Mesma garantia, e quem vê os pagamentos passa a ser você. Hoje a política de segurança do app provavelmente bloqueia qualquer endereço que não seja o nosso (#612).',
            en: '**Your own coordinator (desktop app)** - point at a coordinator you self-host (a URL in Settings). Same guarantee, and the one who sees the payments is you. Today the app’s security policy most likely blocks any address but ours (#612).',
          },
          {
            'pt-BR': '**Local, sem coordenador (versão local)** - nenhum terceiro. O orquestrador local faz tudo. O app de mesa oferece este modo, mas ainda não traz o orquestrador local, então ele não funciona lá (#212).',
            en: '**Local, no coordinator (local build)** - no third party at all. The local orchestrator does everything. The desktop app offers this mode, but it does not include the local orchestrator yet, so the mode does not work there (#212).',
          },
        ],
      },
      {
        k: 'note',
        t: {
          'pt-BR': 'No app de mesa você troca o modo quando quiser nos Ajustes. Só **os aparelhos que assinam** conseguem gastar, mas, até a #567 ser resolvida, o que eles comparam com a transação vem do coordenador. E quem monta a transação sempre vê o que ela paga.',
          en: 'On desktop you switch the mode any time in Settings. Only **the devices that sign** can spend, but until #567 is fixed, what they compare the transaction with comes from the coordinator. And whoever assembles the transaction always sees what it pays.',
        },
      },
    ],
  },
  {
    id: 'security',
    nav: { 'pt-BR': 'Segurança e confiança', en: 'Security and trust' },
    title: { 'pt-BR': 'Modelo de confiança e limites honestos', en: 'Trust model and honest limits' },
    lead: {
      'pt-BR': 'Distinguimos **o que a criptografia garante** do **que o produto impõe**, e não prometemos o que não entregamos.',
      en: 'We distinguish **what the cryptography guarantees** from **what the product enforces**, and we do not promise what we do not deliver.',
    },
    blocks: [
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '**Só valores de teste.** Daira-Emma Hopwood, uma das pessoas que escreveram a especificação do protocolo Zcash, recomenda fortemente não implantar mais cofres deste tipo. Os fundos que ainda estiverem num deles quando o Zcash implantar seu protocolo pós-quântico provisório (uma mudança proposta para lidar com computadores quânticos que quebrem a criptografia de hoje), ou quando o pool Ironwood for congelado numa emergência, provavelmente serão congelados ([pqzcash#49 (em inglês)](https://github.com/zcash/pqzcash/issues/49#issuecomment-7879162707)). Em 23 de dezembro de 2026, a Zcash Foundation escreveu que recomenda não construir nada novo para o Zcash com FROST e pede que quem tem ZEC num multisig FROST retire os fundos agora, e FROST é o método de assinatura que estes cofres usam ([post da Foundation (em inglês)](https://forum.zcashcommunity.com/t/frost-on-zcash-stop-new-deployments-and-move-funds-out-of-frost-multisigs/60479)). Por isso a criação de cofres está fechada, e cada cofre de mainnet que já existe mostra esse aviso. Os cofres que já existem continuam funcionando. Para manter os fundos, Daira-Emma Hopwood recomenda tirá-los agora, com um pagamento normal, para uma carteira blindada comum, de uma só assinatura. Mandá-los para outro cofre Konclave não adianta. Um cofre marcado **Aberto** é a exceção: esta versão do app não consegue assinar um pagamento dele. Não coloque fundos nele. Se ele tiver fundos, escreva para security@deegalabs.com. Guarde só valores que os membros possam perder.',
            en: '**Test amounts only.** Daira-Emma Hopwood, one of the authors of the Zcash protocol specification, strongly recommends against any further deployment of this kind of vault. Funds still in one when Zcash deploys its interim post-quantum protocol (a proposed change to deal with quantum computers breaking today\u2019s cryptography), or when the Ironwood pool is frozen in an emergency, will likely be frozen ([pqzcash#49](https://github.com/zcash/pqzcash/issues/49#issuecomment-7879162707)). On 23 December 2026 the Zcash Foundation wrote that it “recommends against building anything new for Zcash on FROST, and asks anyone who holds ZEC in a FROST multisig to move it out now”, and FROST is the signing method these vaults use ([the Foundation\u2019s post](https://forum.zcashcommunity.com/t/frost-on-zcash-stop-new-deployments-and-move-funds-out-of-frost-multisigs/60479)). So creating new vaults is closed, and every mainnet vault that exists shows this notice. Vaults that already exist keep working. To keep funds, Daira-Emma Hopwood advises moving them out now, with a normal payment, to an ordinary single-signature shielded wallet. Moving them to another Konclave vault does not help. A vault marked **Open** is the exception: this version of the app cannot sign a payment from it. Do not add funds to it. If it holds funds, write to security@deegalabs.com. Keep only amounts the members can afford to lose.',
          },
          {
            'pt-BR': '**Garantido pela criptografia:** gastar exige a assinatura de um quórum: menos de `t` partes não conseguem assinar nem reconstruir a chave, e criar um cofre por DKG nunca calcula a chave inteira em lugar nenhum. **Garantido pela forma como o app é feito (produto, não protocolo):** o seu pedaço da chave fica selado no seu aparelho e só sai dentro do backup cifrado que você exporta, enquanto o app que você carrega for o que publicamos. Cada versão publica uma lista dos arquivos do app web, e quem tem o Node 22 ou mais novo e uma cópia do repositório consegue conferir, de fora do app, que o app web servido pelo site é uma versão publicada, arquivo por arquivo (`node scripts/verify-web.mjs`, [como conferir](https://github.com/deegalabs/konclave/blob/main/docs/VERIFY-WEB.md)). Isso é detecção, para quem roda a verificação, naquele momento: não impede um servidor comprometido, não prova o que outro membro recebeu, e um app instalado ainda não recusa uma atualização que não seja uma versão publicada (#605). **Garantido pela forma como os serviços são feitos (produto, não protocolo):** o relay carrega mensagens da cerimônia seladas ou públicas; depois que todos os membros destravam o cofre no próprio aparelho, o que registra uma chave pública desse aparelho, o relay não fica sabendo para quem vai um pagamento, embora veja os nomes dos membros e o quórum enquanto um cofre é criado; o coordenador nunca recebe o pedaço da chave de ninguém e não consegue mover fundos sozinho, mas guarda a chave de visualização do cofre, então vê o saldo, os pagamentos, os valores, os memos e os nomes dos membros.',
            en: '**Guaranteed by the cryptography:** a quorum signature is required to spend: fewer than `t` shares can neither sign nor rebuild the key, and creating a vault by DKG never computes the whole key anywhere. **Guaranteed by how the app is built (product, not protocol):** your part of the key stays sealed on your device and leaves only inside the encrypted backup you export, for as long as the app you load is the one we published. Each release publishes a list of the web app’s files, and anyone with Node 22 or later and a copy of the repository can check, from outside the app, that the web app the site serves is a published release, file by file (`node scripts/verify-web.mjs`, [how to check](https://github.com/deegalabs/konclave/blob/main/docs/VERIFY-WEB.md)). That is detection, for whoever runs it, at that moment: it does not stop a compromised server, does not prove what another member received, and an installed app does not yet refuse an update that is not a release (#605). **Guaranteed by how the services are built (product, not protocol):** the relay carries sealed or public ceremony messages; once every member has unlocked the vault on their device, which registers a public key of that device, the relay does not learn who a payment pays, though it sees the members’ names and the quorum while a vault is created; the coordinator never receives anyone’s part of the key and cannot move funds on its own, but it holds the vault’s viewing key, so it sees the balance, the payments, the amounts, the memos and the members’ names.',
          },
          {
            'pt-BR': '**Ainda não garantido:** é o coordenador quem monta cada transação, e, até a #567 ser resolvida, um pagamento que o quórum assina só é tão seguro quanto o coordenador. A pergunta “O coordenador do Konclave consegue mudar um pagamento que aprovamos?”, nas [perguntas frequentes](#/docs/faq), explica o que isso quer dizer.',
            en: '**Not guaranteed yet:** the coordinator builds every transaction, and until #567 is fixed, a payment the quorum signs is only as safe as the coordinator. The question “Can Konclave’s coordinator change a payment we approved?”, in the [FAQ](#/docs/faq), explains what that means.',
          },
          {
            'pt-BR': '**Imposto pelo produto (não pela cadeia):** reserva de saldo e expiração de proposta (72 horas) são política da aplicação, não regras na cadeia. Dizemos isso claramente. O quórum é um número só, fixado na criação do cofre; não existe quórum que mude com o valor.',
            en: '**Enforced by the product (not the chain):** balance reservation and proposal expiry (72 hours) are application policy, not on-chain rules. We say so plainly. The quorum is a single number fixed when the vault is created; there is no quorum that changes with the amount.',
          },
          {
            'pt-BR': '**Como o seu pedaço da chave é guardado:** no navegador e no app de mesa, que usa o mesmo código do app numa janela nativa, ele fica cifrado sob a sua frase-senha e só é decifrado na memória, enquanto você usa o app. Guardá-lo no chaveiro do sistema, no app de mesa, está planejado e ainda não foi feito. Na versão local, que cria os cofres por DKG, ele é selado sob uma chave tirada da frase-senha do cofre, e essa chave nunca é guardada. Antes de qualquer envio, o app confere se cada destino é um endereço Zcash válido. Os detalhes técnicos estão na política de segurança do repositório (SECURITY.md).',
            en: '**How your part of the key is kept:** in the browser and in the desktop app, which uses the same app code in a native window, it is stored encrypted under your passphrase and decrypted only in memory while you use the app. Keeping it in the system keychain on the desktop is planned, not done. In the local build, which creates vaults by DKG, it is sealed under a key derived from the vault passphrase, and that key is never stored. Before any send, each destination is checked to be a valid Zcash address. The technical details are in the repository’s security policy (SECURITY.md).',
          },
          {
            'pt-BR': '**Acesso de leitura protegido, não só o gasto:** os dados on-chain de um cofre são blindados, mas o coordenador guarda a chave de visualização e antes respondia leituras a qualquer um com o link público do cofre. Agora cada membro guarda um segredo por cofre, gerado na criação e enviado aos outros membros selado (nunca em claro); o coordenador protege suas leituras - saldo, histórico, membros, livro - e a sala de assinatura atrás de um token derivado dele. Um link vazado não abre nem os livros nem a sala. A lista de cofres marca cada cofre como Privado ou Aberto. Todo voto, proposta, folha, renomeação e envio é assinado pelo aparelho do membro e conferido pelo coordenador, a partir do momento em que um membro daquele cofre o destrava. Limites honestos: a proteção é por cofre (cofres antigos ficam Abertos; atualizá-los no lugar está planejado, #406), e um link vazado ainda mostra o endereço do cofre, quantos membros ele tem e quantos precisam aprovar.',
            en: '**Read access is gated, not just spending:** a vault’s on-chain data is shielded, but the coordinator holds the viewing key and used to answer reads to anyone holding the public vault link. Now every member holds a per-vault secret, minted at creation and sent to the other members sealed (never in the clear); the coordinator gates its reads - balance, history, members, ledger - and the signing room behind a token derived from it. A leaked link opens neither the books nor the room. The vault list marks each vault Private or Open. Every vote, proposal, payroll, rename and send is signed by the member’s device and checked by the coordinator, from the moment a member of that vault unlocks it. Honest limits: the gate is per vault (older vaults stay Open; upgrading them in place is planned, #406), and a leaked link still shows the vault’s address, how many members it has and how many must approve.',
          },
          {
            'pt-BR': '**Um backup vazado não abre o cofre sem a frase-senha:** a exportação de um cofre é um único blob opaco - metadados, o seu pedaço da chave, o segredo por cofre e os beneficiários, tudo cifrado sob a sua frase-senha, só um envelope não-sensível em claro - então um arquivo de backup roubado não revela o id do cofre. Num cofre Privado, uma exportação feita desde 6 de setembro de 2026, com o nosso coordenador no ar, carrega tudo que uma reconstrução precisa: o seu pedaço da chave, o endereço do cofre, a chave de visualização e a altura de onde varrer. Num cofre marcado Aberto a exportação não tem a chave de visualização, e um cofre Aberto ainda não vira Privado no lugar (#406), e esta versão do app não consegue assinar um pagamento dele. Não coloque fundos nele. Se ele tiver fundos, escreva para security@deegalabs.com.',
            en: '**A leaked backup does not open the vault without the passphrase:** a vault’s export is one opaque blob - metadata, your part of the key, the per-vault secret and the beneficiaries all encrypted under your passphrase, only a non-sensitive envelope in the clear - so a stolen backup file does not disclose the vault id. On a Private vault, an export made since 6 September 2026 while our coordinator was reachable carries everything needed to rebuild: your part of the key, the vault’s address, its viewing key and the height to scan from. On a vault marked Open the export lacks the viewing key, and an Open vault cannot become Private in place yet (#406), and this version of the app cannot sign a payment from it. Do not add funds to it. If it holds funds, write to security@deegalabs.com.',
          },
          {
            'pt-BR': '**Sem auditoria:** o Konclave não foi auditado de forma independente. A biblioteca FROST da Zcash Foundation passou por uma auditoria parcial, e ela exclui o FROST rerandomizado, a variante que a Zcash usa. Não guarde valores significativos nele ainda.',
            en: '**Not audited:** Konclave has not been independently audited. The Zcash Foundation’s FROST library was partially audited, and that audit excludes rerandomized FROST, the variant Zcash uses. Do not keep significant funds in it yet.',
          },
        ],
      },
      { k: 'h', t: { 'pt-BR': 'Provado vs pendente', en: 'Proven vs pending' } },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': `**Na mainnet, ${PROOF_COUNT} txids verificáveis** (\`node scripts/verify-proof.mjs\` ou a tela [/proof](#/proof), que lista todos): um pagamento por quórum 2-de-3 (proposto/aprovado no app, assinado por FROST, shares lacrados em repouso); uma folha privada (uma tx Orchard blindada com 3 saídas, cada uma com memo criptografado, 2-de-3 FROST); um pagamento reproduzido ponta a ponta de um cofre criado e financiado do zero; um **envio a partir de um cofre gerado por DKG real** (cerimônia DKG de 3 participantes, chave nunca reconstituída), financiado e gasto por FROST; no dia da ativação do NU6.3/Ironwood, uma **migração Orchard→Ironwood** mais o **primeiro gasto DO pool Ironwood** (ambas V6/NU6.3, 2-de-3 FROST); o **primeiro broadcast assinado NO NAVEGADOR**, de um cofre 2-de-2 nascido de DKG no navegador, duas abas numa máquina só, cada uma assinando com só o seu share pelo relay cego (Arquitetura B); e, depois dele, envios assinados **entre máquinas físicas separadas**, **de um celular** e por um cofre **3-de-4**. Nota honesta: ${PROOF_ORIGINS.dealer} dos ${PROOF_COUNT} usaram um cofre trusted-dealer, em que a chave existiu inteira numa máquina na criação (o pagamento por quórum, a fatia do Gate 1, o cofre-novo, a folha e os dois envios do ciclo Ironwood); os outros ${PROOF_ORIGINS.dkg} vieram de chaves nascidas por DKG real.`,
            en: `**On mainnet, ${PROOF_COUNT} verifiable txids** (\`node scripts/verify-proof.mjs\` or the [/proof](#/proof) page, which lists them all): a 2-of-3 quorum payment (proposed/approved in the app, FROST-signed, shares sealed at rest); a private payroll (one shielded Orchard tx with 3 outputs, each with an encrypted memo, 2-of-3 FROST); a payment reproduced end to end from a freshly created and funded vault; a **send from a real DKG-generated vault** (three-participant DKG ceremony, key never reconstituted), funded and spent by FROST; on NU6.3/Ironwood activation day, an **Orchard→Ironwood migration** plus the **first spend FROM the Ironwood pool** (both V6/NU6.3, 2-of-3 FROST); the **first browser-signed broadcast**, from a browser-DKG 2-of-2 vault, two tabs on one machine, each signing IN THE BROWSER with only its own share over the blind relay (Architecture B); and, after it, sends signed **across separate physical machines**, **from a phone**, and by a **3-of-4** vault. Honest note: ${PROOF_ORIGINS.dealer} of the ${PROOF_COUNT} used a trusted-dealer vault, where the whole key existed on one machine at creation (the quorum payment, the Gate-1 slice, the fresh vault, the payroll, and both sends of the Ironwood cycle); the other ${PROOF_ORIGINS.dkg} came from keys born by real DKG.`,
          },
          {
            'pt-BR': '**Por dry-run** (assina, ainda não transmite): o caminho de assinatura totalmente lacrado (configs abertos só em arquivos temporários, em tmpfs quando o sistema tem um).',
            en: '**By dry-run** (it signs, it does not yet broadcast): the fully-sealed signing path (configs unsealed only to temporary files, in tmpfs where the system has one).',
          },
          {
            'pt-BR': '**No navegador, ao vivo - broadcast PROVADO na mainnet:** DKG multi-dispositivo e assinatura FROST por um relay cego hospedado, sobre um **sighash real** **sob o alpha da própria transação** (o mecanismo Orchard correto, `ak+alpha`), e então transmitido pelo **coordenador hospedado** (Arquitetura B), que nunca recebe um pedaço da chave. Cada dispositivo lê o pagamento da própria transação e o confere com o pagamento aprovado, como o coordenador o informa (#567), antes de a sua parte sair (#610). A leitura aparece enquanto a cerimônia está em andamento, sem pausa para lê-la antes. Provado na mainnet primeiro com duas abas numa máquina só (txid `3022420a…`) e depois entre máquinas físicas separadas, pela internet (txid `aec83baf…`), duas pessoas em dois lugares, cada navegador com só o seu share.',
            en: '**In the browser, live - broadcast PROVEN on mainnet:** multi-device DKG and FROST signing over a hosted blind relay, over a **real sighash** **under the transaction’s own alpha** (the correct Orchard mechanism, `ak+alpha`), then broadcast by the **hosted coordinator** (Architecture B), which never receives a part of the key. Each device reads the payment from the transaction itself and checks it against the approved payment, as the coordinator reports it (#567), before its share moves (#610). The reading is shown while the ceremony runs, with no pause to read it first. Proven on mainnet first with two tabs on one machine (txid `3022420a…`), then across separate physical machines over the internet (txid `aec83baf…`), two people in two places, each browser holding only its own share.',
          },
          {
            'pt-BR': '**Provado por teste:** recuperação social (reparo de share RTS) e o motor de política de herança.',
            en: '**Proven by test:** social recovery (RTS share repair) and the inheritance policy engine.',
          },
          {
            'pt-BR': `**Roadmap, não entregue:** o **multi-nota** ao vivo pelo relay; recuperação social e herança ligadas a um cofre vivo (#58); trocar um assento perdido, os membros ou o quórum de um cofre existente (#154); ler a folha de um CSV no app web. Já **entregues** (não são mais roadmap): o broadcast assinado no navegador, o broadcast entre dispositivos físicos separados, a persistência do share no dispositivo com assinatura-após-restore, e o app de mesa (Tauri, **v${DESKTOP_VERSION}**, uma pré-release; ainda não validado em hardware real, por isso o botão de download do site fica desligado).`,
            en: `**Roadmap, not shipped:** live **multi-note** over the relay; social recovery and inheritance wired into a live vault (#58); replacing a lost seat, or changing the members or the quorum of an existing vault (#154); reading a payroll from a CSV in the web app. Already **shipped** (no longer roadmap): the browser-signed broadcast, a broadcast across separate physical devices, on-device share persistence with sign-after-restore, and the desktop app (Tauri, **v${DESKTOP_VERSION}**, a pre-release; not yet validated on real hardware, so the site’s download button stays off).`,
          },
        ],
      },
      {
        k: 'note',
        t: {
          'pt-BR': 'O diagrama abaixo mostra o aparelho, o relay e a cadeia. Ele deixa duas coisas de fora: o coordenador, que guarda a chave de visualização do cofre, as propostas e os nomes dos membros, e nunca um pedaço da chave; e o pedido de assinatura de um pagamento, que passa pelo relay sem selo até todos os membros destravarem o cofre no próprio aparelho.',
          en: 'The diagram below shows the device, the relay and the chain. It leaves two things out: the coordinator, which holds the vault’s viewing key, the proposals and the members’ names, and never a part of the key; and a payment’s signing request, which crosses the relay unsealed until every member has unlocked the vault on their device.',
        },
      },
      { k: 'img', src: 'diagrams/trust-boundary.svg', alt: { 'pt-BR': 'Fronteira de confiança: o que fica no dispositivo, o que o relay vê, o que a rede vê', en: 'Trust boundary: what stays on the device, what the relay sees, what the chain sees' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Numa página só: [o que dá para conferir, o que está em aberto e o que não afirmamos](#/docs/what-you-can-check).',
          en: 'On one page: [what you can check, what is open, and what we do not claim](#/docs/what-you-can-check).',
        },
      },
    ],
  },
  ...(LEAVE_A_VAULT_PUBLISHED ? [LEAVE_A_VAULT] : []),
  // What you can check, what is open, and what we do not claim, in both languages: docs/WHAT_IS_PROVEN.md
  // is its English source in the repository, and this section says the same thing (#1041). A claim
  // changed there is changed here, no softer: the open limits keep the README's and SECURITY.md's words.
  {
    id: 'what-you-can-check',
    nav: { 'pt-BR': 'O que dá para conferir', en: 'What you can check' },
    title: { 'pt-BR': 'O que dá para conferir, o que está em aberto e o que não afirmamos', en: 'What you can check, what is open, and what we do not claim' },
    lead: {
      'pt-BR':
        'Para quem cuida do dinheiro e está decidindo se usa o Konclave. Uma página, três listas. Ela repete o README, o SECURITY.md, o PROOF.md e o CLAIMS.md; onde eles dizem mais, valem eles.',
      en:
        'For a treasurer deciding whether to use Konclave. One page, three lists. It repeats the README, SECURITY.md, PROOF.md and CLAIMS.md; where they say more, they win.',
    },
    blocks: [
      { k: 'h', t: { 'pt-BR': 'O que dá para conferir hoje', en: 'What you can check today' } },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': `**As transações na rede principal são reais.** A tela [/proof](#/proof) e o [PROOF.md (em inglês)](https://github.com/deegalabs/konclave/blob/main/docs/PROOF.md) listam as ${PROOF_COUNT} transações do Konclave na rede principal da Zcash, cada uma a primeira vez que o Konclave provou uma capacidade na rede de verdade. Rode \`node scripts/verify-proof.mjs\` (Node 18 ou mais novo, sem instalar nada): ele pergunta a exploradores de blocos públicos se cada uma existe e foi minerada, e só termina com \`0\` se todas foram ([PROOF.md, How to run (em inglês)](https://github.com/deegalabs/konclave/blob/main/docs/PROOF.md#how-to-run)).`,
            en: `**The mainnet transactions are real.** The [/proof](#/proof) page and [PROOF.md](https://github.com/deegalabs/konclave/blob/main/docs/PROOF.md) list Konclave's ${PROOF_COUNT} Zcash mainnet transactions, each the first time Konclave proved one capability on the live network. Run \`node scripts/verify-proof.mjs\` (Node 18 or newer, no install): it asks public block explorers whether each one exists and is mined, and exits \`0\` only if every one is ([PROOF.md, How to run](https://github.com/deegalabs/konclave/blob/main/docs/PROOF.md#how-to-run)).`,
          },
          {
            'pt-BR': '**O que a cadeia não mostra.** Na cadeia, uma assinatura FROST não se distingue da assinatura de uma pessoa só, então a cadeia não prova que um quórum assinou. O que atesta isso está escrito no [PROOF.md (em inglês)](https://github.com/deegalabs/konclave/blob/main/docs/PROOF.md#what-on-chain-verification-cannot-prove-alone).',
            en: '**What the chain cannot show.** A FROST signature is indistinguishable on chain from one person’s signature, so the chain cannot prove that a quorum signed. What attests it instead is written down in [PROOF.md](https://github.com/deegalabs/konclave/blob/main/docs/PROOF.md#what-on-chain-verification-cannot-prove-alone).',
          },
          {
            'pt-BR': '**O app web que o site serve.** Cada versão publica um `web-manifest.json`, então quem tem o Node 22 ou mais novo consegue conferir, de fora do app, que o app web servido pelo site é aquela versão, arquivo por arquivo: `node scripts/verify-web.mjs` ([VERIFY-WEB.md (em inglês)](https://github.com/deegalabs/konclave/blob/main/docs/VERIFY-WEB.md)). Isso é detecção, para quem roda a verificação, naquele momento: não impede um servidor comprometido e não prova o que outro membro recebeu ([SECURITY.md (em inglês)](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations)).',
            en: '**The web app the site serves.** Each release publishes a `web-manifest.json`, so anyone with Node 22 or later can check from outside the app that the web app the site serves is that release, file by file: `node scripts/verify-web.mjs` ([VERIFY-WEB.md](https://github.com/deegalabs/konclave/blob/main/docs/VERIFY-WEB.md)). That is detection, for whoever runs it, at that moment: it does not stop a compromised host and does not prove what another member received ([SECURITY.md](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations)).',
          },
          {
            'pt-BR': '**As ferramentas em que nos apoiamos.** O Konclave não reimplementa criptografia. Ele se apoia nas [frost-tools](https://github.com/ZcashFoundation/frost-tools) da Zcash Foundation (`frostd`, `frost-client`, `zcash-sign`) e na biblioteca de referência [`frost`](https://github.com/ZcashFoundation/frost), e no [zcash-devtool](https://github.com/zcash/zcash-devtool) e na [librustzcash](https://github.com/zcash/librustzcash) ([README (em inglês)](https://github.com/deegalabs/konclave/blob/main/README.md#built-on-zcashs-open-source-tools)).',
            en: '**The tools we build on.** Konclave does not reimplement cryptography. It stands on the Zcash Foundation’s [frost-tools](https://github.com/ZcashFoundation/frost-tools) (`frostd`, `frost-client`, `zcash-sign`) and the reference [`frost`](https://github.com/ZcashFoundation/frost) crate, and on [zcash-devtool](https://github.com/zcash/zcash-devtool) and [librustzcash](https://github.com/zcash/librustzcash) ([README](https://github.com/deegalabs/konclave/blob/main/README.md#built-on-zcashs-open-source-tools)).',
          },
          {
            'pt-BR': '**O que o aparelho de um membro confere antes de assinar.** Um aparelho só assina a mensagem que ele mesmo tira da sua cópia da transação, nas duas rodadas da assinatura, então outro membro não consegue trocar a transação por baixo dele. Ele lê o pagamento na transação, confere com o pagamento aprovado, memos incluídos, e recusa uma taxa que não seja exatamente a da ZIP 317 para as ações dela, a um valor por ação que o aparelho aceita. O coordenador ainda escolhe quais notas um pagamento gasta e como o troco é dividido, então pode fazer um pagamento pagar mais taxa do que precisa, dentro dessa regra; o excedente vai para a rede ([SECURITY.md (em inglês)](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations), "Changing what a payment pays"). Isso protege contra um membro, não contra o coordenador, que é quem monta a transação: até a #567 ser resolvida, um pagamento que o quórum assina é tão seguro quanto o nosso coordenador hospedado.',
            en: '**What a member’s device checks before it signs.** A device signs only the message it derives from its own copy of the transaction, in both signing rounds, so another member cannot swap the transaction under it. It reads the payment from the transaction, checks it against the approved payment, memos included, and refuses a fee that is not exactly ZIP 317’s fee for its actions at a rate the device accepts. The coordinator still chooses which notes a payment spends and how its change is split, so it can make a payment pay more fee than it needs, within that rule; the extra goes to the network ([SECURITY.md](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations), "Changing what a payment pays"). That guards against a member, not against the coordinator, which builds the transaction to begin with: until #567 is fixed a payment the quorum signs is only as safe as our hosted coordinator.',
          },
        ],
      },
      { k: 'h', t: { 'pt-BR': 'Em aberto e acompanhado', en: 'Open and tracked' } },
      {
        k: 'note',
        t: {
          'pt-BR': 'O README diz com estas palavras: "O Konclave não passou por auditoria independente e, até a #567 ser resolvida, um pagamento que o quórum assina é tão seguro quanto o nosso coordenador hospedado. Não guarde valores significativos nele ainda." (No original, em inglês: "Konclave has not been independently audited, and until #567 is fixed a payment the quorum signs is only as safe as our hosted coordinator. Do not keep significant funds in it yet.")',
          en: 'The README says it in these words: "Konclave has not been independently audited, and until #567 is fixed a payment the quorum signs is only as safe as our hosted coordinator. Do not keep significant funds in it yet."',
        },
      },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '**Nenhuma auditoria independente.** O Konclave não passou por auditoria independente. A auditoria parcial do FROST feita pela Zcash Foundation deixa de fora o FROST rerandomizado, a variante que a Zcash usa ([SECURITY.md (em inglês)](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations)).',
            en: '**No independent audit.** Konclave has not been independently audited. The Zcash Foundation’s partial audit of FROST excludes rerandomized FROST, the variant Zcash uses ([SECURITY.md](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations)).',
          },
          {
            'pt-BR': '**Uma aprovação ainda não está presa ao conteúdo exato que ela aprova (#567).** Até a #567 ser resolvida, um pagamento que o quórum assina é tão seguro quanto o nosso coordenador hospedado. O que está em aberto: "uma aprovação ainda não está presa ao conteúdo exato da proposta, e o pagamento aprovado com que o aparelho compara é buscado no coordenador na hora de assinar" ([SECURITY.md (em inglês)](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations)). O plano, no título da issue (título original em inglês): "Prender cada aprovação ao conteúdo que ela aprova, e fazer o aparelho conferir isso antes de assinar". O escopo, desde o comentário de 16/10/2026: cada voto assina o conteúdo da proposta, e o aparelho confere esse conteúdo antes de assinar.',
            en: '**An approval is not yet tied to the exact content it approves (#567).** Until #567 is fixed a payment the quorum signs is only as safe as our hosted coordinator. What is open: "an approval is not yet tied to the exact content of the proposal, and the approved payment a device compares with is fetched from the coordinator when it signs" ([SECURITY.md](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations)). The plan, in the issue’s title: "Bind each approval to the content it approves, and have the device check it before signing". Its scope, since the 2026-10-16 comment: every vote signs the proposal’s content, and the device checks that content before it signs.',
          },
          {
            'pt-BR': '**O nosso coordenador hospedado lê os livros do cofre: valores, destinatários e memos (#516).** "O coordenador guarda a chave de visualização de cada cofre e lê os seus livros" ([SECURITY.md (em inglês)](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations)). O plano, no título da issue (título original em inglês): "Provar no aparelho: tirar a chave de visualização do servidor e medir quanto custa". A situação, nas palavras da issue (em inglês no original): em aberto, "com a metade barata agora medida, e não mais estimada".',
            en: '**Our hosted coordinator reads the vault’s books: amounts, recipients and memos (#516).** "The coordinator holds each vault’s viewing key and reads its books" ([SECURITY.md](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations)). The plan, in the issue’s title: "Prove on the device: remove the viewing key from the server, and measure what it costs". Its status, in the issue’s words: open, "with the cheap half now measured rather than estimated".',
          },
          {
            'pt-BR': '**O nosso servidor web poderia servir um app modificado.** "Todo membro que usa o app web o carrega do nosso servidor web, então um servidor comprometido poderia servir a todos eles um app modificado de uma vez, e o quórum não impediria isso." A conferência acima detecta isso para quem a roda; um app instalado ainda não recusa uma atualização que não seja uma versão publicada (#605), e os instaladores de mesa não têm assinatura de código (#606) ([SECURITY.md (em inglês)](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations)).',
            en: '**Our web host could serve a modified app.** "Every member using the web app loads it from our web host, so a compromised host could serve all of them a modified app at once, and the threshold would not stop that." The check above detects it for whoever runs it; an installed app does not yet refuse an update that is not a release (#605), and the desktop installers are not code-signed (#606) ([SECURITY.md](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations)).',
          },
          {
            'pt-BR': '**Todo o resto.** O [SECURITY.md, Known limitations (em inglês)](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations) lista os outros itens em aberto por tipo de ataque, cada um com a sua issue.',
            en: '**Everything else.** [SECURITY.md, Known limitations](https://github.com/deegalabs/konclave/blob/main/SECURITY.md#known-limitations) lists the other open items by kind of attack, each with its issue.',
          },
        ],
      },
      { k: 'h', t: { 'pt-BR': 'O que não afirmamos', en: 'What we do not claim' } },
      {
        k: 'ul',
        items: [
          { 'pt-BR': '**Uma auditoria independente.** Nenhuma foi feita.', en: '**An independent audit.** None has been done.' },
          {
            'pt-BR': '**Que o Konclave está pronto para valores significativos.** O README diz: "Não guarde valores significativos nele ainda."',
            en: '**That Konclave is ready for significant funds.** The README says: "Do not keep significant funds in it yet."',
          },
          {
            'pt-BR': '**Qualquer função que não foi entregue.** Um item do roadmap, uma função planejada ou uma issue aberta não é uma afirmação. O [CLAIMS.md (em inglês)](https://github.com/deegalabs/konclave/blob/main/docs/CLAIMS.md#status-labels-use-them-everywhere) tem os rótulos que toda capacidade anunciada carrega: `proven on-chain`, `dry-run`, `by test` ou `roadmap`.',
            en: '**Any feature that is not shipped.** A roadmap item, a planned feature or an open issue is not a claim. [CLAIMS.md](https://github.com/deegalabs/konclave/blob/main/docs/CLAIMS.md#status-labels-use-them-everywhere) has the labels every stated capability carries: `proven on-chain`, `dry-run`, `by test` or `roadmap`.',
          },
        ],
      },
    ],
  },
  {
    // #485. Deliberately NOT written as reference: the moment a member needs this, the app that
    // holds it is the thing that is gone. So its job is to get the instructions saved WITH the
    // backup while everything still works, not to be read at the moment of the loss.
    id: 'recovery',
    nav: { 'pt-BR': 'Recuperação', en: 'Recovery' },
    title: { 'pt-BR': 'Se você perder o aparelho', en: 'If you lose your device' },
    lead: {
      'pt-BR': 'A exportação cifrada é a sua única cópia reserva. Vale conferir hoje que ela abre - e guardar junto com ela como abrir, porque no dia em que precisar, este app pode ser exatamente o que sumiu.',
      en: 'The encrypted export is your only spare key. Check today that it opens - and save the instructions with it, because on the day you need it, this app may be exactly what is gone.',
    },
    blocks: [
      {
        k: 'p',
        t: {
          'pt-BR': 'O seu pedaço da chave vive só neste aparelho, cifrado sob a sua frase-senha. Nem o cofre, nem os outros membros, nem o servidor têm uma cópia. Isso é o desenho: ninguém pode gastar por você. E é também o risco: se este aparelho sumir e você não tiver uma exportação, o seu assento acaba ali.',
          en: 'Your share of the key lives on this device alone, encrypted under your passphrase. Not the vault, not the other members, not the server holds a copy. That is the design: nobody can spend for you. It is also the risk: if this device is gone and you have no export, your seat ends there.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'O que a exportação carrega', en: 'What the export carries' } },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': 'O seu pedaço da chave, para voltar a assinar.',
            en: 'Your share of the key, so you can sign again.',
          },
          {
            'pt-BR': 'O endereço do cofre e a chave de visualização, para a carteira reconstruída enxergar o dinheiro. A chave de visualização só vem num cofre marcado Privado: a exportação de um cofre marcado Aberto não a tem.',
            en: "The vault's address and viewing key, so a rebuilt wallet can see the money. The viewing key comes only with a vault marked Private: the export of a vault marked Open does not have it.",
          },
          {
            'pt-BR': 'A altura de onde varrer. Sem ela a carteira começa a olhar a partir de hoje e não vê nada do que o cofre já tem - e não há como mandar varrer de novo.',
            en: 'The height to scan from. Without it a wallet starts looking from today and sees nothing the vault already holds - and there is no way to make it look again.',
          },
        ],
      },
      {
        k: 'p',
        t: {
          'pt-BR': 'Tudo isso fica dentro de um único bloco cifrado. Um arquivo vazado não diz de qual cofre ele é.',
          en: 'All of it sits inside a single encrypted blob. A leaked file does not say which vault it belongs to.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Confira agora, não depois', en: 'Check it now, not later' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Um backup que você nunca abriu é uma suposição. Em qualquer computador com Node, baixe o `open-export.mjs` do repositório do Konclave (github.com/deegalabs/konclave, pasta `scripts`), coloque ao lado do seu arquivo e rode:',
          en: 'A backup you have never opened is an assumption. On any computer with Node, download `open-export.mjs` from the Konclave repository (github.com/deegalabs/konclave, folder `scripts`), put it next to your file and run:',
        },
      },
      { k: 'code', t: 'node open-export.mjs konclave-backup-<date>.konclave.json' },
      {
        k: 'p',
        t: {
          'pt-BR': 'Ele pede a frase-senha e responde a pergunta que importa - se está tudo lá dentro - sem imprimir os segredos. Não usa nada além do Node: nem pacote, nem rede, nem o Konclave. É de propósito, porque ele precisa funcionar numa máquina que nunca teve este app.',
          en: 'It asks for your passphrase and answers the question that matters - whether everything is in there - without printing the secrets. It uses nothing but Node: no package, no network, no Konclave. That is deliberate: it has to work on a machine that has never had this app.',
        },
      },
      {
        k: 'note',
        t: {
          'pt-BR': 'Guarde estas instruções JUNTO com o arquivo. No dia em que precisar delas, este texto pode estar exatamente tão indisponível quanto o aparelho que você perdeu. O procedimento completo, com a explicação de cada campo, está em docs/RECOVERY.md no repositório.',
          en: 'Save these instructions WITH the file. On the day you need them, this page may be exactly as unavailable as the device you lost. The full procedure, with every field explained, is in docs/RECOVERY.md in the repository.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'O limite honesto', en: 'The honest limit' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Não existe recuperar uma frase-senha esquecida. Nenhuma. Ela não está no servidor nem com os outros membros, e o arquivo é inútil sem ela - que é a mesma propriedade que o torna seguro guardar em qualquer lugar. Use um gerenciador de senhas. Se desconfiar da frase-senha, troque em Ajustes, depois faça uma exportação nova e apague as cópias antigas: uma exportação antiga continua abrindo com a frase antiga.',
          en: 'There is no recovering a forgotten passphrase. None. It is not on the server and not with the other members, and the file is useless without it - the same property that makes it safe to store anywhere. Use a password manager. If you ever doubt the passphrase, change it in Settings, then make a new export and delete the old copies: an old export still opens with the old passphrase.',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR': 'E se você perder o aparelho mas o cofre seguir: os outros membros continuam com os pedaços deles. Enquanto sobrarem membros suficientes para o quórum, eles seguem pagando; num cofre em que todos precisam assinar (2 de 2), um assento perdido sem exportação trava o dinheiro para sempre. Nos dois casos, o cofre não consegue devolver o seu assento.',
          en: 'And if you lose the device while the vault carries on: the other members still hold their parts. As long as enough of them remain to reach the quorum, they can keep paying; in a vault where everyone must sign (2 of 2), one lost seat without an export locks the money for good. Either way the vault cannot give your seat back.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Um assento perdido ainda não pode ser trocado', en: 'A lost seat cannot be replaced yet' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Se um membro perde o aparelho sem ter uma exportação, ou esquece a frase-senha, o assento dele acabou. O Konclave ainda não consegue reconstruí-lo nem passá-lo para outra pessoa: trocar os membros ou o quórum de um cofre está planejado (#154), e reconstruir o pedaço da chave de quem o perdeu existe só como demonstração (#58).',
          en: 'If a member loses their device without an export, or forgets their passphrase, their seat is gone. Konclave cannot rebuild it or hand it to someone else yet: changing a vault’s members or its quorum is planned (#154), and rebuilding a lost part of the key exists only as a demo (#58).',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR': 'O que fazer no lugar: o cofre antigo continua funcionando enquanto os membros que restam alcançam o quórum dele. Enquanto alcançam, tirem o dinheiro com um pagamento comum, aprovado e assinado pelo quórum, para uma carteira blindada comum, de uma só assinatura. A criação de cofres está fechada, então não há cofre novo para onde levá-lo. Um cofre marcado **Aberto** é a exceção: esta versão do app não consegue assinar um pagamento dele. Não coloque fundos nele. Se ele tiver fundos, escreva para security@deegalabs.com. Se os membros que restam não alcançam mais o quórum, o dinheiro daquele cofre não se move mais. É por isso que cada membro guarda a própria exportação.',
          en: 'What to do instead: the old vault keeps working while the members who remain can still reach its quorum. While they can, move the money out with an ordinary payment that the quorum approves and signs, to an ordinary single-signature shielded wallet. Creating new vaults is closed, so there is no new vault to move it to. A vault marked **Open** is the exception: this version of the app cannot sign a payment from it. Do not add funds to it. If it holds funds, write to security@deegalabs.com. If the members who remain can no longer reach the quorum, the money in that vault cannot be moved again. This is why every member keeps their own export.',
        },
      },
    ],
  },
  {
    id: 'backup',
    nav: { 'pt-BR': 'Backup', en: 'Back up' },
    title: { 'pt-BR': 'Faça backup do seu assento', en: 'Back up your seat' },
    lead: {
      'pt-BR': 'O seu pedaço da chave do cofre vive só neste aparelho. A exportação é a sua única cópia reserva, e leva um minuto.',
      en: 'Your part of the vault’s key lives only on this device. The export is your only spare copy, and it takes a minute.',
    },
    blocks: [
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '**1. Abra o cofre.** Em **Seus cofres**, toque no cartão do cofre; se ele pedir, digite a sua frase-senha e toque em **Entrar →**.',
            en: '**1. Open the vault.** In **Your vaults**, press the vault’s card; if it asks, type your passphrase and press **Enter →**.',
          },
          {
            'pt-BR': '**2. Vá em Ajustes.** No computador fica na barra lateral; no celular, em **Mais**.',
            en: '**2. Go to Settings.** On a computer it is in the side bar; on a phone, under **More**.',
          },
          {
            'pt-BR': '**3.** Na seção **Chaves e cópia reserva**, na linha **Exportar este cofre**, toque em **Exportar…**.',
            en: '**3.** In the section **Keys and spare copy**, on the row **Export this vault**, press **Export…**.',
          },
          {
            'pt-BR': '**4.** Na janela **Exportar este cofre**, digite a frase-senha no campo **Frase-senha deste cofre**.',
            en: '**4.** In the **Export this vault** window, type your passphrase in the field **This vault’s passphrase**.',
          },
          {
            'pt-BR': '**5.** Toque em **Baixar arquivo**. O navegador salva um arquivo chamado `konclave-backup` com a data e a hora em que foi feito, terminado em `.konclave.json` (o nome não diz de que cofre é), onde ele costuma salvar os downloads. Ou toque em **Copiar** e cole o texto numa nota do seu gerenciador de senhas.',
            en: '**5.** Press **Download file**. Your browser saves a file named `konclave-backup` with the date and time it was made, ending in `.konclave.json` (the name does not say which vault it is), wherever it keeps downloads. Or press **Copy** and paste the text into a note in your password manager.',
          },
          {
            'pt-BR': '**6.** Guarde o arquivo em dois lugares que não sejam este aparelho, por exemplo um gerenciador de senhas e um pendrive. Guarde a frase-senha em outro lugar, não junto do arquivo.',
            en: '**6.** Keep the file in two places that are not this device, for example a password manager and a USB stick. Keep the passphrase somewhere else, not next to the file.',
          },
          {
            'pt-BR': '**7.** Na mesma janela, o link **Como abrir este arquivo sem o Konclave →** leva à página [Recuperação](#/docs/recovery), que mostra como conferir que o arquivo abre em qualquer computador com Node, sem o Konclave. Guarde essas instruções junto do arquivo.',
            en: '**7.** In the same window, the link **How to open this file without Konclave →** leads to the [Recovery](#/docs/recovery) page, which shows how to check that the file opens on any computer with Node, without Konclave. Keep those instructions with the file.',
          },
        ],
      },
      {
        k: 'note',
        t: {
          'pt-BR': 'A primeira cópia vinha na criação: o último passo, **Guarde uma cópia do cofre**, oferecia o mesmo arquivo. Se ele disse que a cópia saiu incompleta, faça outra por Ajustes quando o cofre estiver aberto.',
          en: 'The first copy came at creation: the last step, **Save a copy of the vault**, offered the same file. If it said the copy came out incomplete, make another from Settings once the vault is open.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'O que protege o arquivo', en: 'What protects the file' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'A frase-senha. O arquivo inteiro é cifrado com ela: sem ela, o arquivo não diz nem de qual cofre é, e uma frase errada é recusada, nunca vira lixo decifrado. Com ela, o arquivo é o seu assento. Por isso os dois ficam em lugares diferentes.',
          en: 'The passphrase. The whole file is encrypted with it: without it the file does not even say which vault it belongs to, and a wrong passphrase is refused, it never decrypts to garbage. With it, the file is your seat. That is why the two live in different places.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Faça uma exportação nova quando', en: 'Make a new export when' } },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': 'Você trocar a frase-senha. O app lembra, e o arquivo antigo continua abrindo com a frase antiga, então apague as cópias antigas.',
            en: 'You change your passphrase. The app reminds you, and the old file still opens with the old passphrase, so delete the old copies.',
          },
          {
            'pt-BR': 'Você adicionar ou mudar beneficiários, ou renomear o seu assento. O arquivo guarda a lista e o seu nome como estavam quando foi feito.',
            en: 'You add or change beneficiaries, or rename your seat. The file keeps the list and your name as they were when you made it.',
          },
          {
            'pt-BR': 'A cópia disse que saiu incompleta. Num cofre marcado **Privado**, uma exportação nova por Ajustes traz a chave de visualização que faltou. Num cofre marcado **Aberto**, nenhuma cópia consegue trazê-la. Esse cofre não pode ser protegido como está, e esta versão do app não consegue assinar um pagamento dele. Não coloque fundos nele. Se ele tiver fundos, escreva para security@deegalabs.com.',
            en: 'A copy said it came out incomplete. On a vault marked **Private**, a new export from Settings carries the viewing key that was missing. On a vault marked **Open**, no copy can carry it. Such a vault cannot be protected in place, and this version of the app cannot sign a payment from it. Do not add funds to it. If it holds funds, write to security@deegalabs.com.',
          },
        ],
      },
      {
        k: 'note',
        t: {
          'pt-BR': '**Não** junte a exportação de todos os membros num lugar só. Quem tiver os arquivos e as frases-senha de um quórum tem o cofre.',
          en: '**Do not** collect every member’s export in one place. Whoever holds the files and passphrases of a quorum holds the vault.',
        },
      },
    ],
  },
  {
    id: 'restore',
    nav: { 'pt-BR': 'Restaurar', en: 'Restore' },
    title: { 'pt-BR': 'Restaure o seu assento', en: 'Restore your seat' },
    lead: {
      'pt-BR': 'Você precisa do arquivo de exportação (ou do texto dele) e da frase-senha que usou quando o gerou.',
      en: 'You need your export file (or its text) and the passphrase you used when you made it.',
    },
    blocks: [
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '**1.** No aparelho novo, abra o Konclave no navegador e vá em **Seus cofres** (na página inicial, **Meus cofres** abre a mesma tela).',
            en: '**1.** On the new device, open Konclave in the browser and go to **Your vaults** (on the home page, **My vaults** opens the same screen).',
          },
          {
            'pt-BR': '**2.** Toque em **Importar cofre** (Traga um cofre de outro aparelho (arquivo)).',
            en: '**2.** Press **Import a vault** (Bring a vault from another device (a file)).',
          },
          {
            'pt-BR': '**3.** Solte o arquivo `.konclave.json` na caixa, toque em **ou escolher um arquivo…**, ou cole o texto da exportação.',
            en: '**3.** Drop the `.konclave.json` file into the box, press **or choose a file…**, or paste the export text.',
          },
          {
            'pt-BR': '**4.** Quando a janela mostrar **Backup cifrado do cofre** com **✓ válido**, digite a frase-senha no campo **A frase-senha do cofre** e toque em **Importar**.',
            en: '**4.** When the window shows **Encrypted vault backup** with **✓ valid**, type the passphrase in the field **The vault’s passphrase** and press **Import**.',
          },
          {
            'pt-BR': '**5.** O cofre aparece em **Neste aparelho**, com a etiqueta **Compartilhado**, já destravado. Toque no cartão para entrar. Daqui em diante, este aparelho abre o cofre com a frase-senha que você acabou de digitar.',
            en: '**5.** The vault appears under **On this device**, tagged **Shared**, already unlocked. Press its card to go in. From now on, this device opens the vault with the passphrase you just typed.',
          },
          {
            'pt-BR': '**6.** Confira que é o mesmo cofre: em Ajustes, na seção **Este cofre**, leia o código da linha **Impressão do cofre** para outro membro. Os dois devem ver o mesmo código.',
            en: '**6.** Check it is the same vault: in Settings, in the section **This vault**, read the code on the **Vault fingerprint** row to another member. You should both see the same code.',
          },
          {
            'pt-BR': '**7.** Opcional: em Ajustes, em **Acesso neste aparelho**, toque de novo em **Criar passkey**. A passkey nunca vai junto na exportação.',
            en: '**7.** Optional: in Settings, under **Access on this device**, press **Create a passkey** again. A passkey never travels with the export.',
          },
        ],
      },
      { k: 'h', t: { 'pt-BR': 'Se algo der errado', en: 'If something goes wrong' } },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '**"Frase-senha errada para este backup"**: é a frase-senha que você usava quando gerou aquele arquivo, que pode ser uma antiga.',
            en: '**"Wrong passphrase for this backup"**: it is the passphrase you had when you made that file, which may be an older one.',
          },
          {
            'pt-BR': '**"Este cofre já está neste aparelho"**: o cofre já está aqui. Abra pela lista.',
            en: '**"This vault is already on this device"**: the vault is already here. Open it from the list.',
          },
          {
            'pt-BR': 'Se o aparelho antigo ainda funciona: sugerimos manter o assento num aparelho só. Quando o novo abrir o cofre, use **Remover deste aparelho** em Ajustes no antigo.',
            en: 'If the old device still works: we suggest keeping your seat on one device. Once the new one opens the vault, use **Remove from this device** in Settings on the old one.',
          },
        ],
      },
    ],
  },
  {
    id: 'faq',
    nav: { 'pt-BR': 'Perguntas frequentes', en: 'FAQ' },
    title: { 'pt-BR': 'Perguntas frequentes', en: 'Frequently asked questions' },
    lead: {
      'pt-BR': 'As perguntas que um membro faz com o app aberto no celular, respondidas como o produto é hoje.',
      en: 'The questions a member asks with the app open on their phone, answered as the product is today.',
    },
    blocks: [
      { k: 'h', t: { 'pt-BR': 'O que é um cofre, um assento e um quórum?', en: 'What is a vault, a seat and a quorum?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Um cofre é um fundo compartilhado na rede Zcash que um grupo cuida junto. Cada membro tem um assento: o seu pedaço da chave do cofre, guardado selado no seu aparelho (e no backup cifrado que você exporta) e trancado com a sua frase-senha. O quórum é quantos membros precisam aprovar e assinar antes de o dinheiro sair, por exemplo 2 de 3. Nenhum membro move o dinheiro sozinho.',
          en: 'A vault is a shared fund on the Zcash network that a group looks after together. Each member holds a seat: their own part of the vault’s key, kept sealed on their device (and in the encrypted backup they export) and locked with their passphrase. The quorum is how many members must approve and sign before money leaves, for example 2 of 3. No member can move the funds alone.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Por que 2 de 3 é o padrão?', en: 'Why is 2 of 3 the default?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Porque sobrevive a um aparelho perdido. Com 2 de 3, quaisquer dois membros continuam pagando se o terceiro perder o celular; com 2 de 2, um aparelho perdido sem backup trava o dinheiro para sempre, e o app avisa quando o quórum é igual ao número de membros. Um cofre tem de 2 a 5 membros, e o quórum é pelo menos 2.',
          en: 'Because it survives one lost device. With 2 of 3, any two members can still pay if the third loses their phone; with 2 of 2, one lost device without a backup locks the money for good, and the app warns you when the quorum equals the number of members. A vault has 2 to 5 members, and the quorum is at least 2.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Como faço backup do meu assento?', en: 'How do I back up my seat?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Abra o cofre, vá em **Ajustes** e, em **Chaves e cópia reserva**, toque em **Exportar…**. Digite a frase-senha deste cofre e toque em **Baixar arquivo**, ou em **Copiar** para colar num gerenciador de senhas. O arquivo fica trancado com essa frase-senha: sem ela o arquivo não serve para ninguém, e com ela o arquivo é o seu assento, então guarde os dois em lugares diferentes. O [guia de backup](#/docs/backup) tem cada passo.',
          en: 'Open the vault, go to **Settings**, and under **Keys and spare copy** press **Export…**. Type this vault’s passphrase and press **Download file**, or **Copy** to paste it into a password manager. The file is locked with that passphrase: without it the file is useless to anyone, and with it the file is your seat, so keep the two in different places. The [backup guide](#/docs/backup) has every step.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Quando devo fazer um backup novo?', en: 'When should I make a new backup?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Depois de trocar a frase-senha, porque o arquivo antigo continua abrindo com a antiga. Depois de adicionar ou mudar beneficiários, ou renomear o seu assento, porque o arquivo guarda tudo como estava quando foi feito. E quando uma cópia disser que saiu incompleta, o que pode acontecer com a cópia oferecida logo na criação do cofre: faça outra por Ajustes com o cofre aberto. Num cofre marcado **Aberto**, nenhuma cópia traz a chave de visualização, que é o que uma carteira reconstruída precisa para enxergar o dinheiro. Esse cofre não pode ser protegido como está, e esta versão do app não consegue assinar um pagamento dele. Não coloque fundos nele. Se ele tiver fundos, escreva para security@deegalabs.com.',
          en: 'After you change your passphrase, because the old file still opens with the old one. After you add or change beneficiaries, or rename your seat, because the file keeps them as they were when you made it. And when a copy says it came out incomplete, which can happen with the copy offered right after a vault is created: make another from Settings once the vault is open. On a vault marked **Open** no copy carries the viewing key, which is what a rebuilt wallet needs to see the money. Such a vault cannot be protected in place, and this version of the app cannot sign a payment from it. Do not add funds to it. If it holds funds, write to security@deegalabs.com.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Como restauro o meu assento num celular ou computador novo?', en: 'How do I restore my seat on a new phone or computer?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Abra o Konclave no aparelho novo e vá em **Seus cofres**. Toque em **Importar cofre**, solte ou escolha o arquivo de backup (ou cole o texto dele), digite a frase-senha que você usou ao gerar o arquivo e toque em **Importar**. O cofre aparece em **Neste aparelho**, já destravado, e daí em diante este aparelho o abre com essa frase-senha. O [guia de restauração](#/docs/restore) tem cada passo.',
          en: 'Open Konclave on the new device and go to **Your vaults**. Press **Import a vault**, drop in or choose your backup file (or paste its text), type the passphrase you used when you made it, and press **Import**. The vault appears under **On this device**, already unlocked, and from then on this device opens it with that passphrase. The [restore guide](#/docs/restore) has every step.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Perdi o aparelho. O que acontece com o dinheiro?', en: 'I lost my device. What happens to the money?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'O dinheiro não está no seu aparelho; ele continua no cofre. Se você tem backup, restaure num aparelho novo e siga. Se não tem, o seu assento acabou: os outros continuam pagando enquanto sobrarem membros suficientes para o quórum, mas ninguém consegue devolver o seu assento. Apagar os dados do site neste navegador tem o mesmo efeito que perder o aparelho.',
          en: 'The money is not on your device; it stays in the vault. If you have a backup, restore it on a new device and carry on. If you do not, your seat is gone: the others can keep paying as long as enough of them remain to reach the quorum, but nobody can give your seat back. Clearing this browser’s site data has the same effect as losing the device.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Esqueci a minha frase-senha. Alguém pode ajudar?', en: 'I forgot my passphrase. Can anyone help?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Não. Ela não está em nenhum servidor, nenhum outro membro tem, e o seu arquivo de backup só abre com ela, então sem ela o seu assento se perde como num aparelho perdido. Duas coisas ainda salvam o assento: outro aparelho seu que ainda abra o cofre (cada aparelho guarda a sua própria frase-senha, então exporte de lá), ou um backup feito antes de uma troca de frase-senha, que abre com a frase que você usava na época.',
          en: 'No. It is not on any server, no other member has it, and your backup file opens only with it, so without it your seat is lost just as with a lost device. Two things can still save the seat: another of your devices that still opens the vault (each device keeps its own passphrase, so export from there), or a backup made before a passphrase change, which opens with the passphrase you had then.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Dois de nós perderam o acesso num cofre 2 de 3. Ainda dá para pagar?', en: 'Two of us lost access in a 2-of-3 vault. Can we still pay?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Só se um de vocês restaurar um backup. Um único assento restante não alcança um quórum de 2, e ainda não existe como reconstruir assentos perdidos, então sem backup o dinheiro desse cofre não se move mais. É por isso que cada membro guarda o próprio backup.',
          en: 'Not unless one of you restores a backup. A single remaining seat cannot reach a quorum of 2, and there is no way yet to rebuild lost seats, so without a backup the money in that vault cannot be moved again. This is why every member keeps their own backup.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Dá para trocar um membro ou mudar o quórum sem mover o dinheiro?', en: 'Can we replace a member or change the quorum without moving the money?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Ainda não: os membros e o quórum de um cofre ficam fixos na criação, e mudá-los está planejado mas não foi construído. O que fazer hoje: enquanto vocês ainda alcançam o quórum, tirem os fundos com um pagamento aprovado comum para uma carteira blindada comum, de uma só assinatura. A criação de cofres está fechada. Um cofre marcado **Aberto** é a exceção: esta versão do app não consegue assinar um pagamento dele. Não coloque fundos nele. Se ele tiver fundos, escreva para security@deegalabs.com.',
          en: 'Not yet: a vault’s members and quorum are fixed when it is created, and changing them is planned but not built. What to do today: while you still reach the quorum, move the funds out with an ordinary approved payment to an ordinary single-signature shielded wallet. Creating new vaults is closed. A vault marked **Open** is the exception: this version of the app cannot sign a payment from it. Do not add funds to it. If it holds funds, write to security@deegalabs.com.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'O que os servidores do Konclave veem?', en: 'What can Konclave’s servers see?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Três serviços ajudam o grupo: o nosso servidor web, que entrega o próprio app; um relay, que passa mensagens entre os aparelhos dos membros; e um coordenador, que prepara e transmite os pagamentos. O relay não fica sabendo para quem vai um pagamento nem quanto, porque esse pedido vai selado para os aparelhos dos membros. Isso começa quando todos os membros já destravaram o cofre no próprio aparelho, o que registra no coordenador uma chave pública desse aparelho; antes disso, o pedido não vai selado. Enquanto um cofre está sendo criado, o relay vê os nomes dos membros e o quórum. Durante um pagamento ele também vê quais assentos assinam e quando; esse registro não nomeia ninguém nem traz valor (#340). O coordenador guarda a chave de visualização do cofre, então vê o saldo, os pagamentos, os valores, os memos e os nomes dos membros, e nunca recebe o pedaço da chave de ninguém. Os três veem o seu endereço de internet, como qualquer site.',
          en: 'Three services help your group: our web host, which serves the app itself; a relay that passes messages between members’ devices; and a coordinator that prepares and broadcasts payments. The relay does not learn who a payment goes to or how much, because that request is sealed to the members’ devices. That starts once every member has unlocked the vault on their device, which registers a public key of that device with the coordinator; until then the request is not sealed. While a vault is being created, the relay does see the members’ names and the quorum. During a payment it can also see which seats sign and when; that record names no one and carries no amount (#340). The coordinator holds the vault’s viewing key, so it can see the balance, the payments, the amounts, the memos and the members’ names, and it never receives anyone’s part of the key. All three see your internet address, as any website does.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'O coordenador do Konclave consegue mudar um pagamento que aprovamos?', en: 'Can Konclave’s coordinator change a payment we approved?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Hoje, sim, se ele fosse malicioso ou invadido. Sozinho ele não move fundos, porque todo pagamento precisa das assinaturas do quórum. Mas é ele quem monta cada pagamento, e até a #567 sair o voto não serve para conferi-lo: o voto fica preso à proposta, ainda não ao conteúdo exato dela, e é o coordenador quem fornece o pagamento aprovado com o qual o seu aparelho compara a transação. Por isso pedimos que você ainda não guarde valores significativos no Konclave.',
          en: 'Today, yes, if it were malicious or compromised. It cannot move funds on its own, because every payment needs your quorum’s signatures. But it builds every payment, and until #567 lands the vote is not a check on it: a vote is tied to the proposal, not yet to its exact content, and the coordinator supplies the approved payment your device compares the transaction with. This is why we ask you not to keep significant funds in Konclave yet.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'E se os servidores do Konclave saírem do ar?', en: 'What if Konclave’s servers go down?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'O dinheiro continua no cofre, na rede Zcash, mas enquanto o nosso coordenador ou o nosso relay estiver fora do ar nenhum pagamento sai. Se perdêssemos de vez os dados de um cofre, o que é preciso para reconstruí-lo só sobraria nos backups dos membros: num cofre marcado **Privado**, um backup feito desde 6 de setembro de 2026, com o nosso coordenador no ar, leva a chave de visualização do cofre ([confira o seu](#/docs/recovery)). Sem nenhum backup assim, o dinheiro do cofre não pode ser gasto, mesmo que membros suficientes assinem. Com um backup, a reconstrução em si ainda não existe, nem do nosso lado nem como uma ferramenta que o grupo rode sem os nossos servidores (#214, #613). Por isso, faça o seu backup agora e guarde no Konclave só o que o grupo aguentaria deixar parado por um tempo.',
          en: 'Your money stays in the vault, on the Zcash network, but while our coordinator or our relay is down no payment can be made. If we lost a vault’s data for good, what it takes to rebuild the vault would survive only in the members’ backups: on a vault marked **Private**, a backup made since 6 September 2026, while our coordinator was reachable, carries the vault’s viewing key ([check yours](#/docs/recovery)). Without such a backup, the vault’s money cannot be spent, even if enough members sign. With one, the rebuild itself is not built yet, neither on our side nor as a tool your group can run without our servers (#214, #613). So make your backup now, and keep in Konclave only what the group could leave untouched for a while.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Quem tem o link do nosso cofre vê o nosso dinheiro?', en: 'Can someone with our vault link see our money?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Não num cofre marcado **Privado** na sua lista: o coordenador se recusa a mostrar saldo, histórico, propostas ou membros sem um segredo que só os membros têm. O link ainda revela o endereço do cofre, quantos membros ele tem e quantos precisam aprovar. Num cofre antigo marcado **Aberto**, quem tem o link lê os livros pelo coordenador. A blockchain, nos dois casos, não mostra nada disso.',
          en: 'Not on a vault marked **Private** in your list: the coordinator refuses to show its balance, history, proposals or members without a secret only members hold. The link still reveals the vault’s address, how many members it has and how many must approve. On an older vault marked **Open**, anyone with the link can read its books through the coordinator. The blockchain shows none of it either way.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Quanto custa um pagamento, e quanto tempo leva?', en: 'What does a payment cost, and how long does it take?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'O único custo é a taxa da rede Zcash, uma fração pequena de um ZEC: a tela de pagamento mostra a estimativa antes de você propor (0,0001 ZEC para um pagamento simples: duas ações de 5.000 zatoshis cada), e uma folha custa um pouco mais por linha. Desde o bloco 3.590.000, minerado em 19 de novembro, o aparelho também aceita 1.000 zatoshis por ação, a taxa da ZIP 2009, um padrão proposto para carteiras Zcash, e o coordenador a paga num cofre quando o aparelho de cada assento informou que a aceita; a estimativa continua usando a taxa maior das duas. Ela conta as ações de um pagamento que gasta uma nota; um pagamento que gasta mais notas pode precisar de mais ações e custar mais do que a estimativa. O Konclave não cobra taxa própria. Depois que o quórum aprova e assina, o pagamento costuma entrar num bloco em poucos minutos. Uma proposta que não alcança o quórum expira em 72 horas.',
          en: 'The only cost is the Zcash network fee, a small fraction of a ZEC: the payment screen shows the estimate before you propose (0.0001 ZEC for a single payment: two actions at 5,000 zatoshis each), and a payroll costs a little more per line. Since block 3,590,000, mined on 19 November, a device also accepts 1,000 zatoshis per action, the rate of ZIP 2009, a proposed Zcash wallet standard, and the coordinator pays it for a vault once every seat’s device has reported that it accepts it; the estimate keeps using the higher of the two rates. It counts the actions of a payment that spends one note; a payment that spends more notes can need more actions and cost more than the estimate. Konclave adds no fee of its own. Once the quorum approves and signs, the payment usually lands in a block within minutes. A proposal that does not reach its quorum expires after 72 hours.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Como confiro um pagamento na blockchain, e por que não vejo o valor?', en: 'How do I check a payment on the blockchain, and why can’t I see the amount?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Abra o pagamento enviado e toque em **ver no explorador ↗** (ou no estado dele no **Livro**) para vê-lo num explorador público da Zcash. O explorador mostra que a transação existe e em que bloco está, mas não o valor, quem enviou ou quem recebeu, porque o pagamento é blindado: essa ausência é a privacidade funcionando. Dentro do cofre, o **Livro** mostra os detalhes para os membros.',
          en: 'Open the sent payment and press **view in explorer ↗** (or its status in the **Ledger**) to see it on a public Zcash explorer. The explorer shows that the transaction exists and which block it is in, but not the amount, the sender or the recipient, because the payment is shielded: that missing detail is the privacy working. Inside the vault, the **Ledger** shows the details to the members.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Uso o app web ou o app de mesa? Como coloco no celular e como atualizo?', en: 'Should I use the web app or the desktop app? How do I put it on my phone, and how do I update?' } },
      {
        k: 'p',
        t: {
          'pt-BR': `Use o app web: é a versão usada no dia a dia. Para tê-lo no celular, abra a página inicial, toque em **Baixar** e depois em **Instalar no aparelho**, quando o navegador oferecer; no iPhone, use **Compartilhar → Adicionar à Tela de Início**. Existe um app de mesa (v${DESKTOP_VERSION} no GitHub, uma pré-release), mas ele ainda não foi validado em computadores reais e não é assinado, por isso o site mantém o botão de download desligado. Não há nada para atualizar à mão: quando sai uma versão nova, aparece a barra **Nova versão disponível** com o botão **Atualizar**.`,
          en: `Use the web app: it is the version in daily use. To keep it on your phone, open the home page, press **Download** and then **Install on this device** when your browser offers it; on an iPhone, use **Share → Add to Home Screen**. A desktop app exists (v${DESKTOP_VERSION} on GitHub, a pre-release), but it has not been validated on real computers yet and it is not code-signed, so the website keeps its download button off. There is nothing to update by hand: when a new version is out, a **New version available** bar appears with an **Update** button.`,
        },
      },
      { k: 'h', t: { 'pt-BR': 'O que faz "Destravar com este aparelho"?', en: 'What does "Unlock with this device" do?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'É um atalho que você liga em **Ajustes**, em **Acesso neste aparelho**, com **Criar passkey**, para este aparelho abrir os livros do cofre do mesmo jeito que você destrava o próprio aparelho. Ele só deixa ler: aprovar e enviar sempre pedem a frase-senha. Vale só no aparelho onde foi criado e não vai junto no backup, então configure de novo depois de restaurar num aparelho novo.',
          en: 'It is a shortcut you turn on in **Settings**, under **Access on this device**, with **Create a passkey**, so this device opens the vault’s books the way you unlock the device itself. It only lets you read: approving and sending always ask for your passphrase. It works only on the device where you created it and does not travel in a backup, so set it up again after restoring on a new device.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Como sei que estou no Konclave de verdade?', en: 'How do I know I am on the real Konclave?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'O Konclave na web só fica em **www.konclave.xyz**. Confira o endereço na barra do navegador antes de abrir um convite, digitar a frase-senha ou importar um backup: uma cópia do app em outro endereço parece igual e pode guardar o seu assento. As telas de importar e destravar também mostram o endereço em que o app está rodando, e avisam quando não é o oficial. Mas uma cópia pode apagar esse aviso ou mostrar um endereço falso, então o que vale é a barra do navegador, não a página. Todo convite que o Konclave cria aponta para www.konclave.xyz, de onde quer que tenha sido criado; se um convite abrir em outro endereço, não continue e avise quem o enviou. O app de mesa, baixado dos lançamentos do projeto no GitHub, não tem barra de endereço: o que vale para ele é de onde você o baixou, então baixe só dessa página.',
          en: 'On the web, Konclave only lives at **www.konclave.xyz**. Check the address in your browser’s bar before you open an invite, type your passphrase or import a backup: a copy of the app at another address looks the same and can hold your seat. The import and unlock screens also show the address the app is running on, and warn you when it is not the official one. But a copy can remove that warning or fake the address it shows, so the address bar is what counts, not the page. Every invite Konclave makes points to www.konclave.xyz, wherever it was made; if an invite opens at another address, do not go on and tell whoever sent it. The desktop app, downloaded from the project’s releases on GitHub, has no address bar: what counts for it is where you downloaded it from, so download it only from that page.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'O Konclave é auditado? O que ainda não está pronto?', en: 'Is Konclave audited? What is not done yet?' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Não. O Konclave não passou por auditoria independente, e a auditoria parcial da Zcash Foundation na biblioteca de base não cobre a variante que a Zcash usa, então não guarde valores significativos nele ainda. Ainda não existem: troca de um assento perdido ou dos membros, recuperação de membro e herança (só como demonstração), leitura de folha por arquivo CSV no app web, e um app de mesa validado.',
          en: 'No. Konclave has not been independently audited, and the Zcash Foundation’s partial audit of the underlying library does not cover the variant Zcash uses, so do not keep significant funds in it yet. Not built yet: replacing a lost seat or changing the members, member recovery and inheritance (they exist only as demos), reading a payroll from a CSV file in the web app, and a validated desktop app.',
        },
      },
    ],
  },
  {
    id: 'roadmap',
    nav: { 'pt-BR': 'Roteiro', en: 'Roadmap' },
    title: { 'pt-BR': 'Para onde o Konclave vai', en: 'Where Konclave is going' },
    lead: {
      'pt-BR':
        'O caminho do Konclave, um passo de cada vez. Cada etapa aponta para as issues e pull requests do GitHub onde o trabalho é acompanhado. É um plano, não uma promessa: a ordem pode mudar com o que aprendermos.',
      en:
        'Konclave’s path, one step at a time. Each step points at the GitHub issues and pull requests where the work is tracked. It is a plan, not a promise: the order can change with what we learn.',
    },
    blocks: [
      {
        k: 'p',
        t: {
          'pt-BR': `Textos das etapas revistos em ${ROADMAP_AS_OF['pt-BR']}.`,
          en: `Step texts last reviewed on ${ROADMAP_AS_OF.en}.`,
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            'As etapas estão na ordem em que pretendemos trabalhar. Uma etapa pode começar antes de a anterior terminar; quando uma espera por outra, ou por alguém de fora do time (uma revisão, quem mantém uma biblioteca), dizemos aqui o que ela espera. Os nossos próprios defeitos vêm antes de qualquer coisa nova. Quando uma etapa toca uma biblioteca que a comunidade usa, primeiro oferecemos a melhoria a quem a mantém.',
          en:
            'The steps are in the order we intend to work on them. A step can start before the one before it is done; when one waits on another, or on someone outside the team (a reviewer, a library’s maintainers), we say here what it is waiting for. Our own defects come before anything new. When a step touches a library the community uses, we first offer the improvement to the people who maintain it.',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            'Três termos aparecem muito aqui. A **chave de visualização** deixa ler o saldo, os pagamentos e os memos de um cofre, e não deixa gastar. O **coordenador** é o servidor que monta e transmite as transações do cofre; ele nunca recebe um pedaço da chave. O **relay** só repassa mensagens entre os aparelhos dos membros e o coordenador. Mais em [Coordenação](#/docs/coordination) e [Segurança e confiança](#/docs/security).',
          en:
            'Three terms come up often here. The **viewing key** lets someone read a vault’s balance, payments and memos, and does not let them spend. The **coordinator** is the server that builds and broadcasts the vault’s transactions; it never receives a part of the key. The **relay** only passes messages between the members’ devices and the coordinator. More in [Coordination](#/docs/coordination) and [Security and trust](#/docs/security).',
        },
      },
      {
        k: 'p',
        t: {
          'pt-BR':
            `Cada etapa aponta para as issues e pull requests do GitHub onde o trabalho é acompanhado. Passe o mouse sobre um número, ou chegue nele pelo teclado, para ver o título; no celular, os títulos aparecem embaixo de cada etapa. Ler esta página não faz nenhum pedido ao GitHub; só seguir um link para lá faz. O estado ao lado de cada número é o que o GitHub mostrava em ${REFS_AS_OF['pt-BR']}: uma issue fechada ou um pull request mesclado lá não quer dizer que a mudança já está no ar.`,
          en:
            `Each step points at the GitHub issues and pull requests where the work is tracked. Hover over a number, or reach it with the keyboard, to see the title; on a phone, the titles are listed under each step. Reading this page makes no request to GitHub; only following a link there does. The state next to each number is what GitHub showed on ${REFS_AS_OF.en}: an issue closed or a pull request merged there does not mean the change is live.`,
        },
      },
      { k: 'h', t: { 'pt-BR': 'Em paralelo às etapas', en: 'Alongside the steps' } },
      { k: 'stages', numbered: false, items: ROADMAP_NOW },
      { k: 'h', t: { 'pt-BR': 'As etapas', en: 'The steps' } },
      { k: 'stages', numbered: true, items: ROADMAP_STEPS },
      { k: 'h', t: { 'pt-BR': 'Mais adiante', en: 'Further ahead' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Trabalho já mapeado que ainda não tem lugar na ordem.',
          en: 'Work already mapped that has no place in the order yet.',
        },
      },
      { k: 'stages', numbered: false, items: ROADMAP_LATER },
      { k: 'h', t: { 'pt-BR': 'Devolver às bibliotecas', en: 'Giving back to the libraries' } },
      {
        k: 'ul',
        items: [
          {
            'pt-BR': '[WebZjs](https://github.com/ZcashCommunityGrants/WebZjs): oferecer a quem o mantém a varredura e o gasto na Ironwood, e sincronizar sem threads.',
            en: '[WebZjs](https://github.com/ZcashCommunityGrants/WebZjs): offer its maintainers Ironwood scanning and spending, and syncing without threads.',
          },
          {
            'pt-BR': '[zcash_client_memory](https://github.com/zcash/zcash_client_memory): testar o suporte a Ironwood proposto para ela com os dados de um cofre real e relatar o que encontrarmos.',
            en: '[zcash_client_memory](https://github.com/zcash/zcash_client_memory): test the Ironwood support proposed for it against a real vault’s data and report what we find.',
          },
          {
            'pt-BR': '[librustzcash](https://github.com/zcash/librustzcash): cada lacuna de WebAssembly que aparecer, sempre com uma reprodução.',
            en: '[librustzcash](https://github.com/zcash/librustzcash): every WebAssembly gap we hit, always with a reproduction.',
          },
          {
            'pt-BR': '[FROST da Zcash Foundation](https://github.com/ZcashFoundation/frost): mostrar um pedaço perdido da chave sendo reconstruído, funcionando para pessoas comuns, e documentar um formato de backup, que hoje não tem padrão.',
            en: '[The Zcash Foundation’s FROST](https://github.com/ZcashFoundation/frost): show a lost part of the key being rebuilt, working for ordinary people, and document a backup format, which has no standard today.',
          },
        ],
      },
      {
        k: 'note',
        t: {
          'pt-BR':
            'Discorda da ordem, ou quer ajudar numa etapa? Comente na issue, ou no [tópico do Konclave no fórum](https://forum.zcashcommunity.com/t/konclave-a-group-vault-on-zcash-frost/57218).',
          en:
            'Disagree with the order, or want to help with a step? Comment on the issue, or on [Konclave’s forum thread](https://forum.zcashcommunity.com/t/konclave-a-group-vault-on-zcash-frost/57218).',
        },
      },
    ],
  },
  {
    id: 'run-it',
    nav: { 'pt-BR': 'Rodar localmente', en: 'Run it' },
    title: { 'pt-BR': 'Rodar localmente', en: 'Run it locally' },
    lead: {
      'pt-BR': 'Sem engine, sem fundos, sem setup: um passo a passo de console de cada caso de uso contra o backend real (em processo, sem servidor).',
      en: 'No engine, no funds, no setup: a console walkthrough of every use case against the real backend (in-process, no server).',
    },
    blocks: [
      { k: 'code', t: 'cargo run --manifest-path orchestrator/Cargo.toml --example simulate' },
      {
        k: 'p',
        t: {
          'pt-BR': 'Ele imprime o fluxo inteiro: o cofre, a segurança autoritativa de endereço, propor e aprovar até o quórum, uma recusa, uma folha privada (N beneficiários) e o livro/CSV itemizado.',
          en: 'It prints the whole flow: the vault, authoritative address safety, propose and approve to quorum, a refusal, a private payroll (N beneficiaries), and the itemized ledger/CSV.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'O app completo', en: 'The full app' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'Rode o app no navegador por um bridge local (saldo/assinatura ao vivo exigem os binários do engine, compilados conforme `engine/versions.lock`):',
          en: 'Run the app in the browser via a local bridge (live balance/signing needs the engine binaries built per `engine/versions.lock`):',
        },
      },
      {
        k: 'code',
        t: 'pnpm install && pnpm -C ui run build\ncargo run --manifest-path orchestrator/Cargo.toml --bin konclave -- serve --web ui/dist\n# then open the printed http://127.0.0.1:4762',
      },
      {
        k: 'note',
        t: {
          'pt-BR': 'A página `/net` roda contra o servidor local em `http://127.0.0.1:4762/#/net`, ou ao vivo no app hospedado; a criação de cofres está fechada nos dois. As propostas são aprovadas e assinadas no app, no painel de assinatura da proposta.',
          en: 'The `/net` page works against the local server at `http://127.0.0.1:4762/#/net`, or live on the hosted app; creating new vaults is closed on both. Proposals are approved and signed in the app, from the proposal’s signing panel.',
        },
      },
    ],
  },
  {
    id: 'sdk',
    nav: { 'pt-BR': 'SDK', en: 'SDK' },
    title: { 'pt-BR': 'SDK: @konclave/frost', en: 'SDK: @konclave/frost' },
    lead: {
      'pt-BR':
        'A mesma engine WASM que assina no app do Konclave, empacotada como uma primitiva reutilizável de navegador para FROST na Zcash Orchard, com o share secreto **guardado selado no dispositivo**, de onde só sai num backup cifrado que o próprio membro exporta.',
      en:
        'The same WASM engine that powers Konclave’s signing in the app, packaged as a reusable browser primitive for FROST on Zcash Orchard, with the secret share **kept sealed on the device**, leaving it only inside an encrypted backup the member exports.',
    },
    blocks: [
      { k: 'h', t: { 'pt-BR': 'O que é', en: 'What it is' } },
      {
        k: 'p',
        t: {
          'pt-BR':
            '`@konclave/frost` (pasta `sdk/`) é um wrapper fino e tipado sobre o núcleo `konclave-wasm`. Ele expõe as quatro operações que o Konclave usa por dentro, para você montar seu próprio produto de custódia compartilhada sem reimplementar criptografia: **DKG real** (geração distribuída de chave), **assinatura de grupo** (FROST redpallas rerandomizado, compatível com Orchard), **selagem ECIES** (X25519 → HKDF-SHA256 → XChaCha20-Poly1305 para os pacotes secretos da rodada 2 do DKG) e **recuperação social RTS** (Repairable Threshold Scheme).',
          en:
            '`@konclave/frost` (the `sdk/` folder) is a thin, typed wrapper over the `konclave-wasm` core. It exposes the four operations Konclave uses internally, so you can build your own shared-custody product without reimplementing cryptography: **real DKG** (distributed key generation), **group signing** (rerandomized FROST redpallas, Orchard-compatible), **ECIES sealing** (X25519 → HKDF-SHA256 → XChaCha20-Poly1305 for the DKG round-2 secret packages), and **RTS social recovery** (Repairable Threshold Scheme).',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Instalação', en: 'Install' } },
      {
        k: 'p',
        t: {
          'pt-BR': 'O pacote ainda não está publicado no npm. Gere a partir do repositório (`sdk/`, que usa o núcleo `konclave-wasm` já compilado em `ui/src/wasm-pkg/`). O binário `.wasm` (grande) **não** é embutido no pacote: sirva-o você mesmo e aponte o `init()` para a URL dele:',
          en: 'The package is not published to npm yet. Build it from the repository (`sdk/`, which uses the `konclave-wasm` core already compiled in `ui/src/wasm-pkg/`). The large `.wasm` binary is **not** bundled in the package: serve it yourself and point `init()` at its URL:',
        },
      },
      { k: 'code', t: '# from a clone of github.com/deegalabs/konclave\npnpm install\npnpm -C sdk run build' },
      {
        k: 'code',
        t:
          "import { init, DkgSession } from '@konclave/frost'\n\n// Point at the wasm artifact you serve (from konclave-wasm / ui/src/wasm-pkg).\nawait init(new URL('konclave_wasm_bg.wasm', import.meta.url))\n\n// Drive a t-of-n DKG over any transport; the secret share stays in WASM,\n// it never crosses into JS. Move only the public/sealed bytes over your relay.\nconst session = new DkgSession(/* threshold */ 2, /* participants */ 3, myTag)",
      },
      {
        k: 'note',
        t: {
          'pt-BR':
            'Limite honesto: o SDK é a **camada de assinatura**, não um construtor de transações Zcash. Ele produz uma assinatura de grupo FROST que verifica; ligar isso a uma transação Orchard transmitida ainda exige a ponte PCZT (`konclave-signer`) do lado nativo. Licença Apache-2.0 / MIT.',
          en:
            'Honest limit: the SDK is the **signing layer**, not a Zcash transaction builder. It produces a verifying FROST group signature; wiring that to a broadcast Orchard transaction still needs the native-side PCZT bridge (`konclave-signer`). Licensed Apache-2.0 / MIT.',
        },
      },
    ],
  },
  {
    id: 'mcp',
    nav: { 'pt-BR': 'MCP', en: 'MCP' },
    title: { 'pt-BR': 'Servidor MCP: um tesoureiro de IA', en: 'MCP server: an AI treasurer' },
    lead: {
      'pt-BR':
        'Um servidor Model Context Protocol que deixa um agente de IA **ler o cofre e propor** pagamentos, mas **nunca assinar nem enviar**. À prova de agente único: mesmo uma IA não move fundos sozinha.',
      en:
        'A Model Context Protocol server that lets an AI agent **read the vault and propose** payments, but **never sign or send**. Single-agent-proof: even an AI cannot move funds alone.',
    },
    blocks: [
      { k: 'h', t: { 'pt-BR': 'A ideia', en: 'The idea' } },
      {
        k: 'p',
        t: {
          'pt-BR':
            'A pasta `mcp-server/` expõe o cofre a um assistente de IA (Claude e outros clientes MCP) pela API do bridge local. A escolha de design é o ponto todo: as ferramentas de **leitura** (cofres, saldo, transações, propostas, livro) e de **proposta** (pagamento e folha) existem; as ferramentas de **assinar** e **transmitir** foram deixadas de fora **de propósito**. Funciona só com a versão local (`konclave serve`); cofres do app web não são alcançados por ele.',
          en:
            'The `mcp-server/` folder exposes the vault to an AI assistant (Claude and other MCP clients) via the local bridge API. The design choice is the whole point: **read** tools (vaults, balance, transactions, proposals, ledger) and **propose** tools (payment and payroll) exist; the **sign** and **broadcast** tools were deliberately left out. It works with the local build (`konclave serve`) only; vaults in the web app are not reachable from it.',
        },
      },
      { k: 'h', t: { 'pt-BR': 'Por que isso importa', en: 'Why it matters' } },
      {
        k: 'p',
        t: {
          'pt-BR':
            'O mesmo princípio que protege o cofre de uma pessoa comprometida protege-o de um agente comprometido. Um assistente pode redigir a folha do mês e propô-la; a autoridade de gasto continua sendo **o quórum de humanos aprovando com seus próprios shares**. A IA participa da parte trabalhosa (contas, rascunhos) sem jamais tocar na autoridade que move dinheiro.',
          en:
            'The same principle that protects the vault from a compromised person protects it from a compromised agent. An assistant can draft the month’s payroll and propose it; the spend authority remains **the human quorum approving with their own shares**. The AI does the tedious part (accounting, drafts) without ever touching the money-moving authority.',
        },
      },
      {
        k: 'code',
        t:
          'tools exposed:   list_vaults · get_vault · get_balance · get_transactions ·\n                 list_proposals · get_ledger · propose_payment · propose_payroll\ntools withheld:  (none for sign) · (none for send)   <-  by design',
      },
      {
        k: 'note',
        t: {
          'pt-BR': 'Aponte seu cliente MCP para o `mcp-server/` com a URL do bridge local (`konclave serve`) rodando. É um leitor + propositor, nunca um signatário.',
          en: 'Point your MCP client at `mcp-server/` with the local bridge (`konclave serve`) running. It is a reader + proposer, never a signer.',
        },
      },
    ],
  },
]
