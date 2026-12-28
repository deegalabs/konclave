// Real addresses for tests (#1187). The screens read an address through the seal's verdict, so a
// test needs one that decodes. Each vector here was encoded by zcash_address from fixed receivers
// (Orchard keys from SpendingKey::from_bytes([k; 32]), transparent hashes of a repeated byte), or
// copied from konclave-seal/tests/verdict.rs and ZIP 320. Their keys are public: send nothing to them.

/** Mainnet unified addresses, Revision 0, one Orchard receiver each: sixteen different payees. */
export const U1 = [
  'u1ljgj2vz0uzz5ku88wq07pqwepyyaw6azem5rnl56xu0wfjkxpkd84e40y36wy6da7fvcd845jwl09pg9uwc5zlx0cead3xsz7vuqm5z2',
  'u1nac7ga93s2uadscaajavnz6fk4mcqpr5xgdl9rqcaeu7vdzz2pfjy2tqw3epz3mgfkg9h0rh87mm0td90pn9a7mj68799cthmc56h22h',
  'u134dtp3w8nptyjmytgdlrh467ecpfhlem7ld0kcyut39n5ndcsmnpzdq3sqpy54wrc3e20h5tqv3gwjjw6zk63h8j40f40lfv4y570l9z',
  'u1ecjp272vpshtzdyxy738p4tuvaqwvcg7k7u0neua2f684hgmf2et73vk508zxdx30tw93z067tskkxkc5qczs8wrz3p9k6s7w5y2c7u5',
  'u1dvldcuxpqvx88rmccuu057y9l0h4cl924slav4fgulmcgx4ghna64dhyj4gh9uf8maqkvgy7c20nlv23xcz5m6qgan7wc7zql5kwk9eu',
  'u18g84cdm9gt34stfp0hfd3h3egf8t9hxl4zc5zd3vhus0tec2q9fwsmk9cj5vjhec90k3efxn7he2yzjapcyfxvfre8470aq6ty5k48aj',
  'u1qk9vluxp64rnu0mxyvhatpf9zwfe3vee2tryy7qs2fm2mj8jc2jtvy4lqd5y9glj9stuxfpknxf0j6l7mk0h5xewyykue920c5vf33uz',
  'u1g3a2y772cd93lrt0vgm6rcpc8xl985usc78h9a8fy3d36kxpccwq7f5xkuqwy7n2773ay7lptgrwzpyfthsemr73sf2vde5d7uhgxw5h',
  'u1rhlgfrdqfjt2uvht37cnjpqefzmnapf6zlej3a8wneu8a9ze429u6hnd3p56eujc723t6ned99euzhtsl59ytz2s6t5qacxalq3mr7ms',
  'u1glht97cau69h94366sxvaqjq9vfh2wn4gjkzjm6ywevv9r96ues230qht9nexszayx5eemhpn2vp5exyn3g98gdud0qxqgdwdvwzl48g',
  'u1han30cz3danthj997wpkuhcwutzh383mcjmfgz5rgccyt3qjqy83hs5u02jxcjgtd0wwf2p3kgnfwnaxqz30wapefj9322t76gnux7y0',
  'u1mes6yf00l547hvpmhalp6zel4ycv3ef6n98v4pzqaaxvrjdhh53vxk95j99qsckw0ylhatf54m3anvftyhydffnzvkpwzllk5ujwlk4v',
  'u1p950zyy4lad7yucyzhxqe86d2ah4ph95segu7appnqu68t0e408q38lqputtl478htysfmaavkps4kwmrc846xhv85xhdfc57sw4fvuv',
  'u1ns52zrf8jyu3u5ap0wmqket86mahjp9dxghp650jfxnfn6tyh4yw6gx3lnd572tzxugl2thm0ntqpd42xhrc0rg9uv34yr0jpupzrg3x',
  'u1td8ws9g2utj7ae85aa9a3v6l88utuahqk2e7cranmg95r0j3jr9k2mpu8wmh0t7t00je9z6sut4hjwgzyk0y2kxeq95tzad0wcut8950',
  'u1n6yu96vj0znzfzaggm66fs228as5rcefyxcw35cdeej7lv260wnn2lentweclcn6xdfl4dc4zc0pswe9fwfape4rj89fx2yeaswspqet',
] as const
/** Revision 2 (ZIP 316), Orchard only: payable. */
export const ZU_ORCHARD = 'zu1lxzqjumlv407sjly3yz6dgshmmcep3w5kk5jp5anvjr3p8vgusg4a3yqvvcm2j2wssr65zqajrmejugz804d6jvzaazkc0amsg3lryat'
/** Revision 2 with a transparent item and Orchard: payable to Orchard. */
export const TU_ORCHARD = 'tu1qnzxttygvuu2c2zd4xp9ad5c8t50t8wlqprc3e20ty67jd263cyv0eseqcg4rd37pz4e28eththpwt55857npwphp2m20wh6t4tjk936puy0l6wu3fsew3r62w9kk326x9mc7ehl35d'
/** Revision 2, the draft post-quantum typecode 0x04 alone (so `zu1`): valid, no receiver a vault pays. */
export const ZU_PQ_ONLY = 'zu1uax6r424ufnangg6l24lv5n3dqvdxsvujunzmjxy0xffxnezgdwtvnwsngyznaag5z4w5mrgg6qpf8uvn5t8g96a'
/** Revision 2, 0x04 beside P2PKH, no Orchard: its only receiver a vault reads is transparent. */
export const TU_PQ_AND_P2PKH = 'tu10e0jcqvejap5y6c092e25q7mghyug8pajpkaawsuh8u7tqcjhfn8gdjllanrzy9fajmum9apqjdwx3ykjf4n4vq8w9wz0z9lf5jrfflap9jh36gtq7fsq7esrxn'
/** Revision 2, P2PKH only: valid, and transparent. */
export const TU_P2PKH_ONLY = 'tu1xhkkusaft7m7zuj6am23wjlxjguqfkv3cpunqenqkg625z7y4rlysfu5x8j4s2v273j'
/** A testnet unified address with Orchard: the wrong network for a mainnet vault. */
export const UTEST = 'utest1tuxnkpkkgj9gapl62qtea3a9z3vkckdguvu7gnfcdlake6qtj2t6d3pavyxmnvhsn4qmpmn0uxcey5f3puhjdnl2pm4899yc7ug6nw6a'
/** #1186 (a): Orchard beside an unknown item, the issue's own vector. */
export const UA_ORCHARD_AND_UNKNOWN = 'u1mt5nawpp605jtszq06rdg3yxlugslmfyn76ryr5j7876gr4axgx602tlahh8ye88cv9ct3yju8luje0z4arz3kgrhacaezsx8mmpg3fuunxxw0slas8cxcj3lkypwzaj74nplpf07sxy5xw9mpu0xqhtfcgrmfx2'
/** #1186 (b): the unknown item alone. */
export const UA_UNKNOWN_ONLY = 'u14vcwzjzdrkahe2v9klpg8a2fujpsr9v000lu23vk734u90uhn6rllz97vf4pw5aacuvvat2yk7c8y3w26gc0wk6c'
export const SAPLING = 'zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z'
export const T1 = 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs'
export const T1_OTHER = 't1ReofhrEYPGtY7mFwuFtxrXWoAH4kNoFDu'
/** More transparent payees, P2PKH. */
export const T1_MORE = ['t1UDSGBP23hUwPT8PYrhSnkW4eRzxtU3UuA', 't1UJk98Dm6pM5mvkMkTpa9711e7vFHgTUbz', 't1UQ4254W9wDEAQNKx4whVTVxdoqXZ2qo33'] as const
export const T3 = 't3QnafB44BGtp3BvDfhqLRUQL2ywz835UZj'
/** ZIP 320's own example. */
export const TEX = 'tex1s2rt77ggv6q989lr49rkgzmh5slsksa9khdgte'
export const SPROUT = 'zcMd6dv5qYFknpuseYgiNTT2hnXXKpVBiM3MshQ6qzHu9MdNzHWsiX8t2BwSp3JUw7oALKhQSK5YKTy2YFkRyrTbPQfSV1i'
