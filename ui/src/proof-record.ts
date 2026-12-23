// The mainnet transactions the /proof screen lists, in the order of the table in docs/PROOF.md.
//
// THE TABLE IS THE RECORD, and this is a copy of it the app can ship. The screen held its own list
// of eight from the day it was written, and nothing connected that list to the record, so the
// record grew to nineteen while the screen and the in-app docs went on saying eight.
//
// A copy is allowed to exist because `proof-record.test.ts` reads docs/PROOF.md and fails when
// the two disagree: a row missing here, a row here that the record does not have, a different
// order, a different block. Adding a row to the record without adding it here does not merge.
//
// The count is never written down. The screen renders this list and the in-app docs read its
// length, so there is no number to fall behind.
//
// `origin` says how the vault's key was made, which the chain cannot show. It is checked against
// the attribution table in docs/CLAIMS.md by the same test.
//   dealer  a trusted dealer held the whole key at creation and split it
//   dkg     Distributed Key Generation: the key was never whole on any machine

export type ProofLocale = 'pt-BR' | 'en'
export type ProofOrigin = 'dealer' | 'dkg'

export type ProofTx = {
  txid: string
  /** The height it was mined at, as public explorers report it. */
  block: number
  origin: ProofOrigin
  label: Record<ProofLocale, string>
}

/** The record itself, for a reader who wants what each row rests on in full. */
export const PROOF_RECORD_URL = 'https://github.com/deegalabs/konclave/blob/main/docs/PROOF.md'

export const PROOF_TXS: readonly ProofTx[] = [
  {
    txid: '43433a109d3f2a078c0a9269ccb156392ade7a1f7ac1532981611eda1e59a572',
    block: 3397342,
    origin: 'dealer',
    label: {
      en: 'Application-driven 2-of-3 quorum payment (FROST-signed, broadcast)',
      'pt-BR': 'Pagamento por quórum 2-de-3 conduzido pelo app (assinado por FROST, transmitido)',
    },
  },
  {
    txid: 'f63ee64d7bc086a8286631d03936ec2ca2ca57f4e4c63712fc95c1f02c522360',
    block: 3396616,
    origin: 'dealer',
    label: {
      en: 'Gate-1 CLI-driven vertical-slice payment',
      'pt-BR': 'Pagamento do Gate 1, fatia vertical pela CLI',
    },
  },
  {
    txid: '6c898239e05fdd1ccce5d650fa25eeabb10d1645a3fdbc36ab5fd3ac8d4fd35f',
    block: 3413636,
    origin: 'dealer',
    label: {
      en: '2-of-3 FROST payment from a freshly created and funded vault (reproduced end to end)',
      'pt-BR': 'Pagamento 2-de-3 FROST de um cofre criado e financiado do zero (reproduzido ponta a ponta)',
    },
  },
  {
    txid: 'b1e24c07fcd629e6e6ea6809ffeb5d2e311054781740c6a5db73dabc94d0e1b4',
    block: 3413648,
    origin: 'dealer',
    label: {
      en: 'Private multi-output payroll (3 outputs, one encrypted memo each), 2-of-3 FROST',
      'pt-BR': 'Folha privada multi-saída (3 saídas, um memo criptografado cada), 2-de-3 FROST',
    },
  },
  {
    txid: 'aab00f903b65e32d1adac317820a85fc97d15c2dcd788b3657ce36773e230ff3',
    block: 3413792,
    origin: 'dkg',
    label: {
      en: '2-of-3 FROST send from a real DKG-generated vault (key never reconstituted), broadcast to mainnet',
      'pt-BR': 'Envio 2-de-3 FROST de um cofre gerado por DKG real (chave nunca reconstituída), transmitido à mainnet',
    },
  },
  {
    txid: '54266f478505160adfb039c7c76f5615f1536a34059ab30e9f24781ec2e5c494',
    block: 3428205,
    origin: 'dealer',
    label: {
      en: 'Orchard→Ironwood migration (NU6.3/V6), 2-of-3 FROST, seeds the Ironwood pool',
      'pt-BR': 'Migração Orchard→Ironwood (NU6.3/V6), 2-de-3 FROST, semeia o pool Ironwood',
    },
  },
  {
    txid: '36c60f1e3f602c2ac13c9f5b0687f248522499fc5a8b69311605336457226c95',
    block: 3428246,
    origin: 'dealer',
    label: {
      en: "Konclave's first spend FROM the Ironwood pool on mainnet (NU6.3/V6), 2-of-3 FROST",
      'pt-BR': 'Primeiro gasto do Konclave DO pool Ironwood na mainnet (NU6.3/V6), 2-de-3 FROST',
    },
  },
  {
    txid: '3022420a8bcf17ffd5511163c18ee9b5996a3ba44747e4eff6794bdd3f04ccee',
    block: 3429922,
    origin: 'dkg',
    label: {
      // This said "each device". The record says two tabs on one machine, so the screen does too.
      en: "Konclave's first browser-signed mainnet broadcast: a browser-DKG 2-of-2 vault, each tab signing in the browser with only its own share over the blind relay (Architecture B), Ironwood pool. Two tabs on one machine.",
      'pt-BR': 'Primeiro broadcast do Konclave na mainnet assinado NO NAVEGADOR: cofre 2-de-2 nascido de DKG no navegador, cada aba assinando com só o seu share pelo relay cego (Arquitetura B), pool Ironwood. Duas abas numa máquina só.',
    },
  },
  {
    txid: '64f94d290f409f0e80b7985213bf0089a82b5c8de13e587d096ad57be7ae7f32',
    block: 3460108,
    origin: 'dkg',
    label: {
      en: 'Browser-signed send where every member signs and the last signer sends: a 2-of-2 browser-DKG vault, each device signing with its own share, the device that closed the quorum broadcasting',
      'pt-BR': 'Envio assinado no navegador em que todos assinam e o último a assinar envia: cofre 2-de-2 nascido de DKG no navegador, cada dispositivo assinando com o seu share, e o dispositivo que fechou o quórum transmitindo',
    },
  },
  {
    txid: 'b496fc3ce0b728f840b5346127a7757c670b4e38f55f0f7198b4a2e43a902898',
    block: 3460538,
    origin: 'dkg',
    label: {
      en: '3-of-4 browser-DKG vault, browser-signed, operated by someone other than the maintainer. The largest quorum proven.',
      'pt-BR': 'Cofre 3-de-4 nascido de DKG no navegador, assinado no navegador, operado por alguém que não é o mantenedor. O maior quórum provado.',
    },
  },
  {
    txid: '7c4c1dd5d8522dc14a77b4a37ebb0846d5a3b7ed0c507c9cede2de09480490ea',
    block: 3461704,
    origin: 'dkg',
    label: {
      en: 'Private payroll on the web path, after Ironwood: 2 beneficiaries in one V6 transaction, a 2-of-2 browser-DKG vault, approved once and signed by both devices',
      'pt-BR': 'Folha privada pelo caminho web, depois do Ironwood: 2 beneficiários numa única transação V6, cofre 2-de-2 nascido de DKG no navegador, aprovada uma vez e assinada pelos dois dispositivos',
    },
  },
  {
    txid: 'aec83baf22ee9eaab1281d43a7efb4abed619154980a935bf37ddc00171a938a',
    block: 3460285,
    origin: 'dkg',
    label: {
      en: 'Across separate physical machines, over the internet: a 2-of-2 browser-DKG vault, proposed and approved by one person and co-signed by another on a different computer in a different place, each browser holding only its own share. Where the signers were rests on the two operators and the ceremony trail, not on the block.',
      'pt-BR': 'Entre máquinas físicas separadas, pela internet: cofre 2-de-2 nascido de DKG no navegador, proposto e aprovado por uma pessoa e coassinado por outra, em outro computador e em outro lugar, cada navegador com só o seu share. Onde os signatários estavam se apoia nos dois operadores e no registro da cerimônia, não no bloco.',
    },
  },
  {
    txid: '2d861b8f6fe6e1959b15364f484a532aad6cd4d30066850360a72206ece5d06b',
    block: 3463297,
    origin: 'dkg',
    label: {
      en: 'Signed from a phone, through the installed app: a 2-of-2 browser-DKG vault, the closing signature made on an Android phone in a mobile browser, its share sealed on that phone. The chain cannot show the device, so this rests on the operator and the ceremony trail, not on the block.',
      'pt-BR': 'Assinado de um celular, pelo app instalado: cofre 2-de-2 nascido de DKG no navegador, a assinatura que fechou o quórum feita num celular Android, em navegador móvel, com o share lacrado nesse celular. A cadeia não mostra o dispositivo, então isto se apoia no operador e no registro da cerimônia, não no bloco.',
    },
  },
  {
    txid: 'ef80a1812275eccb58a032cdeeb1769e4890949257578c45e78348bcc07040c6',
    block: 3463857,
    origin: 'dkg',
    label: {
      en: 'Survived a live injection of a bogus response (#394): an outsider holding only the public vault id posted a well-formed but cryptographically bogus signing response into a running 2-of-2 ceremony, and the coordinator skipped it and collected the real signatures. The chain shows a normal send. The injection is attested by the captured room trace, not by the block.',
      'pt-BR': 'Sobreviveu a uma injeção ao vivo de resposta falsa (#394): alguém de fora, só com o id público do cofre, postou numa cerimônia 2-de-2 em andamento uma resposta de assinatura bem formada e criptograficamente falsa, e o coordenador a ignorou e recolheu as assinaturas verdadeiras. A cadeia mostra um envio normal. A injeção é atestada pelo registro capturado da sala, não pelo bloco.',
    },
  },
  {
    txid: '047fe6cafe792f72c38eb6cd379e7c43be9c79cf20801288cab342580e896db3',
    block: 3464505,
    origin: 'dkg',
    label: {
      en: 'The relay blind to the payment (#63): a send from a 2-of-2 browser-DKG vault with the signing request sealed to keys the devices derive from their shares, so whoever runs the relay sees only ciphertext. The chain shows a normal send. The blindness of the relay is attested by the captured room trace, not by the block.',
      'pt-BR': 'O relay cego para o pagamento (#63): envio de um cofre 2-de-2 nascido de DKG no navegador, com o pedido de assinatura lacrado para chaves que os dispositivos derivam dos seus shares, de modo que quem opera o relay só vê texto cifrado. A cadeia mostra um envio normal. A cegueira do relay é atestada pelo registro capturado da sala, não pelo bloco.',
    },
  },
  {
    txid: '3fa08dceaa1d0a8f553ee68f6ddcf879b90f3cc7a19c370ace023ef5b2ecf81e',
    block: 3473869,
    origin: 'dkg',
    label: {
      en: 'Opaque from the outside, with a live payment inside (#476): a 2-of-3 vault proposed, approved, signed and sent while an observer holding only the vault id polled the coordinator. Every private read was refused and the public answer stayed identical, byte for byte, before, during and after. The chain shows only a shielded V6 transaction. The observation during the payment rests on the run the operator described, not on the block.',
      'pt-BR': 'Opaco por fora, com um pagamento acontecendo por dentro (#476): um cofre 2-de-3 propôs, aprovou, assinou e enviou enquanto um observador, só com o id do cofre, consultava o coordenador. Toda leitura privada foi recusada e a resposta pública ficou idêntica, byte a byte, antes, durante e depois. A cadeia mostra só uma transação V6 blindada. A observação durante o pagamento se apoia na execução descrita pelo operador, não no bloco.',
    },
  },
  {
    txid: '47e4e5dddedf08f6e92e25a69c17f7198a652e25e458107ffce2313a347ef291',
    block: 3475607,
    origin: 'dkg',
    label: {
      en: 'Every governance write authenticated (#288): a 2-of-3 vault where the proposal, the approval and the send were each signed by a key derived from the share of the seat, and refused without one. The chain cannot show this. What attests it is the coordinator refusing the identical request made without a signature.',
      'pt-BR': 'Toda escrita de governança autenticada (#288): um cofre 2-de-3 em que a proposta, a aprovação e o envio foram, cada um, assinados por uma chave derivada do share do assento, e recusados sem ela. A cadeia não mostra isso. O que atesta é o coordenador recusando o pedido idêntico feito sem assinatura.',
    },
  },
  {
    txid: '7d6b3dec5a39ebca1c8228304d5c347ab36b7f4283910b7acccd333aed7fc346',
    block: 3484231,
    origin: 'dkg',
    label: {
      en: 'A 2-of-3 vault signed with one seat deliberately absent, after the seat-poisoning fix (#399/#515). The 2-of-3 shape can be checked by anyone from the open vault endpoint of the coordinator. That a seat was left absent is attested by the operator who ran it and by nothing else.',
      'pt-BR': 'Um cofre 2-de-3 assinou com um assento ausente de propósito, depois da correção do envenenamento de assento (#399/#515). O formato 2-de-3 pode ser conferido por qualquer pessoa no endpoint aberto do cofre no coordenador. Que um assento ficou ausente é atestado pelo operador que executou, e por mais nada.',
    },
  },
  {
    txid: '075ecfe9f8664634ee906ac1cd1949edf60f77b81dc51afebf1203ddd662f685',
    block: 3484695,
    origin: 'dkg',
    label: {
      en: 'The device recognised the vault’s own change before signing (#281): a 2-of-2 vault sending 0.0001 ZEC in a transaction that carries change. The chain cannot show the check. What attests it is that the change went to the internal receiver of the vault, which differs from its receive address, and the device recognised it as its own. That send was signed before devices read the payment from the transaction itself and checked it against the approved one (#610), and an approval is not yet tied to the exact content of the proposal (#567).',
      'pt-BR': 'O dispositivo reconheceu o troco do próprio cofre antes de assinar (#281): um cofre 2-de-2 enviando 0,0001 ZEC numa transação que carrega troco. A cadeia não mostra a conferência. O que atesta é que o troco foi para o receptor interno do próprio cofre, diferente do endereço de recebimento, e o dispositivo o reconheceu como seu. Esse envio foi assinado antes de os aparelhos lerem o pagamento da própria transação e o conferirem com o aprovado (#610), e a aprovação ainda não fica presa ao conteúdo exato da proposta (#567).',
    },
  },
  {
    txid: '1c53fe50c3179754b622b3a96efb43bd3ab0073b38c32bbccbec6d752c361ff4',
    block: 3506220,
    origin: 'dkg',
    label: {
      en: 'First transaction on the released engine in production (#608, #120): a private payroll of one line, one V6 transaction, from a vault its operator describes as a 2-of-3 created in the web app, broadcast by the production coordinator right after the 2026-10-04 release went live. The chain cannot show which engine built it. What attests it is the deploy record in engine/versions.lock: the sha256 checked on the deploy host, the sizes checked in the container and the commit the coordinator reports.',
      'pt-BR': 'Primeira transação no motor lançado, em produção (#608, #120): folha privada de uma linha, uma transação V6, de um cofre que o operador descreve como 2-de-3 criado no app web, transmitida pelo coordenador de produção logo depois de a versão de 04/10/2026 entrar no ar. A cadeia não mostra qual motor a montou. O que atesta é o registro do deploy em engine/versions.lock: o sha256 conferido na máquina do deploy, os tamanhos conferidos no contêiner e o commit que o coordenador informa.',
    },
  },
  {
    txid: 'ac696b9f5e261cf7c38e017a5651a57705360d0756e803b8199cc81f1ad75c58',
    block: 3527232,
    origin: 'dkg',
    label: {
      en: 'First production send on the redeployed coordinator (commit 404a8bb, deployed for the 0.14.0 release): a vault its operator describes as 2-of-2, signed on two devices in the 0.13.2 web app about three hours after the new coordinator went live. The chain shows an ordinary shielded V6 transaction with nothing transparent and cannot show which coordinator built it, nor the 2-of-2 shape. That rests on the commit the coordinator reports, the build recorded in engine/versions.lock and the operator, not on the block.',
      'pt-BR': 'Primeiro envio de produção no coordenador reimplantado (commit 404a8bb, implantado para a versão 0.14.0): um cofre que o operador descreve como 2-de-2, assinado em dois aparelhos no app web 0.13.2, cerca de três horas depois de o novo coordenador entrar no ar. A cadeia mostra uma transação blindada V6 comum, sem nada transparente, e não mostra qual coordenador a montou nem o formato 2-de-2. Isso se apoia no commit que o coordenador informa, no build registrado em engine/versions.lock e no operador, não no bloco.',
    },
  },
  {
    txid: '8d198b019078abce564dfdfa3cb8588089a413733b41e549b8222599bc810c8e',
    block: 3529405,
    origin: 'dkg',
    label: {
      en: 'A send on the coordinator built at c08c935 (the 0.15.0 coordinator, deployed 2026-10-24 17:49 in Brasilia): a vault its operator describes as 2-of-2, signed on two devices in the web app about 45 minutes after that coordinator went live. The chain shows an ordinary shielded V6 transaction with nothing transparent and cannot show which coordinator built it. That rests on the commit the coordinator reports and on the operator, not on the block.',
      'pt-BR': 'Um envio no coordenador construído em c08c935 (o coordenador da 0.15.0, implantado em 24/10/2026 às 17:49 em Brasília): um cofre que o operador descreve como 2-de-2, assinado em dois aparelhos no app web cerca de 45 minutos depois de esse coordenador entrar no ar. A cadeia mostra uma transação blindada V6 comum, sem nada transparente, e não mostra qual coordenador a montou. Isso se apoia no commit que o coordenador informa e no operador, não no bloco.',
    },
  },
  {
    txid: 'b232f20c07e917c2c1fee67a31c5c06d72e30719b05cce6fe4ee0889f7ea341c',
    block: 3543421,
    origin: 'dkg',
    label: {
      en: 'First send in production after NU7 that we recorded (16 blocks after NU7 activated): a shielded payment from a vault its operator describes as 2-of-2, approved and signed on two devices in the production web app v0.16.0 and built by the production coordinator at commit aa778cd. Read from the chain through lightwalletd and zcash-devtool: a v6 transaction under the NU7 consensus branch, fee 0.00015 ZEC. The chain cannot show the 2-of-2 shape, the two devices, nor which build made it. That rests on the commit the coordinator reports, the version the web app shows and the operator, not on the block. It is the first such send we recorded, not one checked across every vault.',
      'pt-BR': 'Primeiro envio em produção depois da NU7 que registramos (16 blocos depois de a NU7 ativar): um pagamento blindado de um cofre que o operador descreve como 2-de-2, aprovado e assinado em dois aparelhos no app web de produção v0.16.0 e montado pelo coordenador de produção no commit aa778cd. Lido da cadeia via lightwalletd e zcash-devtool: uma transação v6 sob o ramo de consenso da NU7, taxa de 0,00015 ZEC. A cadeia não mostra o formato 2-de-2, os dois aparelhos, nem qual build a montou. Isso se apoia no commit que o coordenador informa, na versão que o app web mostra e no operador, não no bloco. É o primeiro envio assim que registramos, não um conferido em todos os cofres.',
    },
  },
  {
    txid: '3d60747c059dc966e86be3c1f71fd5e43304d920d5a8b1b7473cfdee4426167d',
    block: 3544485,
    origin: 'dkg',
    label: {
      en: 'A private payroll of two lines on the coordinator code released as v0.17.0, on staging: two payroll lines, both to the same address, in one v6 transaction, from a staging vault its operator describes as 2-of-2, built by the staging coordinator at commit 17bef799, fee 0.00015 ZEC. Staging is a separate deployment that runs on mainnet, so this is a real mainnet transaction, but the production coordinator did not make it. The chain cannot show that it pays two lines, the 2-of-2 shape, nor which coordinator built it. That rests on the commit the staging coordinator reports and on the operator, not on the block.',
      'pt-BR': 'Uma folha privada de duas linhas no código do coordenador lançado como v0.17.0, em staging: duas linhas de folha, ambas para o mesmo endereço, em uma transação v6, de um cofre de staging que o operador descreve como 2-de-2, montada pelo coordenador de staging no commit 17bef799, taxa de 0,00015 ZEC. Staging é uma implantação separada que roda na mainnet, então esta é uma transação real da mainnet, mas não foi o coordenador de produção que a fez. A cadeia não mostra que ela paga duas linhas, o formato 2-de-2, nem qual coordenador a montou. Isso se apoia no commit que o coordenador de staging informa e no operador, não no bloco.',
    },
  },
  {
    txid: '7ac245adabb92482300e0322488dd864230e143297380e8bbb387bdfd5b5c7a9',
    block: 3590637,
    origin: 'dkg',
    label: {
      en: 'First production payment at the lower ZIP 2009 fee: 1,000 zatoshis per logical action instead of 5,000, read from the chain as a v6 transaction with two Ironwood actions and nothing transparent, paying 0.00002 ZEC, mined 637 blocks after block 3,590,000, the height from which ZIP 2009 says wallets should switch. A shielded payment from a vault its operator describes as 2-of-2, approved and signed on two devices in the production web app v0.21.0 and built by the production coordinator at commit e5e581ee, about 45 minutes after the operator set that coordinator to use each vault\'s own fee permission instead of 5,000 for every vault. The chain shows the fee and the two actions and cannot show the 2-of-2 shape, the two devices, which coordinator built it, nor when its fee setting changed. That rests on the commit the coordinator reports, the version the web app shows and the operator, not on the block.',
      'pt-BR': 'Primeiro pagamento em produção com a taxa menor do ZIP 2009: 1.000 zatoshis por ação lógica em vez de 5.000, lido da cadeia como uma transação v6 com duas ações Ironwood e nada transparente, que paga 0,00002 ZEC, minerada 637 blocos depois do bloco 3.590.000, a altura a partir da qual o ZIP 2009 diz que as carteiras devem trocar. Um pagamento blindado de um cofre que o operador descreve como 2-de-2, aprovado e assinado em dois aparelhos no app web de produção v0.21.0 e montado pelo coordenador de produção no commit e5e581ee, cerca de 45 minutos depois de o operador configurar esse coordenador para usar a permissão de taxa de cada cofre em vez de 5.000 para todos. A cadeia mostra a taxa e as duas ações e não mostra o formato 2-de-2, os dois aparelhos, qual coordenador a montou, nem quando a configuração de taxa mudou. Isso se apoia no commit que o coordenador informa, na versão que o app web mostra e no operador, não no bloco.',
    },
  },
  {
    txid: '30ca322cde7db015a0cc9ffd751b5019a57b132e8efe569780d7deac544b61bf',
    block: 3687557,
    origin: 'dkg',
    label: {
      en: 'A production payment after the NU8 upgrade (2,557 blocks after NU8 activated at block 3,685,000): a shielded payment from a vault its operator describes as 2-of-3, signed, by the operator\'s account, in the browser by two members, and built by the production coordinator at commit 2b2082c1 (the v0.27.2 code). Read from the chain: a v6 transaction under the NU8 consensus branch, with two Ironwood actions, nothing transparent and a fee of 0.00002 ZEC. The chain cannot show the 2-of-3 shape, the two signatures from the browser, nor which coordinator built it. That rests on the commit the coordinator reports and on the operator, not on the block. This is not the first production payment after NU8: by the operator\'s account, at least one other was mined earlier the same day (92be74ee…, block 3,686,170), and it has no row here.',
      'pt-BR': 'Um pagamento em produção depois da atualização NU8 (2.557 blocos depois de a NU8 ativar no bloco 3.685.000): um pagamento blindado de um cofre que o operador descreve como 2-de-3, assinado, segundo o operador, no navegador por dois membros, e montado pelo coordenador de produção no commit 2b2082c1 (o código da v0.27.2). Lido da cadeia: uma transação v6 sob o ramo de consenso da NU8, com duas ações Ironwood, nada transparente e taxa de 0,00002 ZEC. A cadeia não mostra o formato 2-de-3, as duas assinaturas feitas no navegador, nem qual coordenador a montou. Isso se apoia no commit que o coordenador informa e no operador, não no bloco. Este não é o primeiro pagamento em produção depois da NU8: pelo relato do operador, pelo menos um outro foi minerado antes, no mesmo dia (92be74ee…, bloco 3.686.170), e não tem linha aqui.',
    },
  },
]

/** How many of the listed transactions came from each kind of vault. Counted, never typed. */
export function proofOriginCounts(): Record<ProofOrigin, number> {
  return {
    dealer: PROOF_TXS.filter((t) => t.origin === 'dealer').length,
    dkg: PROOF_TXS.filter((t) => t.origin === 'dkg').length,
  }
}
