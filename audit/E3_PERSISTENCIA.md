# E3 — Persistência com dados reais

Onda 3 do plano de auditoria pré-deploy. Escopo do plano: ida e volta com o formato real de cada módulo obrigatório; atualização de quem já tem dado local, sem perda; ciclo completo com dois perfis de Chrome (a extensão grava → sobe → o outro perfil baixa → a tela mostra); edição simultânea; exclusão propagando. **Aprovação:** os 7 módulos obrigatórios com ida e volta sem perda em formato real; atualização sem perder nada; conflito com comportamento conhecido e documentado.

**Nível de evidência: N2** — o código real da extensão (`data-sync-manager.js`, `crm.js`, `tasks.js`, `crm/crm.js`, ações rápidas, equipe, Autopilot) contra as rotas reais do backend (SQLite) — **e navegador real**: a extensão inteira em dois perfis de Chromium contra o servidor local, com o WhatsApp simulado (nenhuma mensagem enviada).

## Resumo

| | |
|---|---|
| Módulos com ida e volta | **8** (os 7 obrigatórios + a equipe do painel, que estava fora da sincronização) × 8 cenários = **78/78** com o `data-sync-manager.js` real, no formato que cada tela grava |
| Ciclo real com 2 Chromium | **17/17** verificações; com a extensão de antes da E3, **9 de 17 falham** |
| Correções | **12 defeitos de persistência** (E3-1 a E3-12) — **2 P0** (abrir o painel apagava o CRM e as tarefas do navegador) — e 2 fora da onda (SEG-02 dependência, LGP-01b URL padrão) |
| Suíte do backend | 76 suítes / 499 testes (após E3-2) → **79 suítes / 604 testes**, 0 falhas |
| Testes da extensão | 220 → **236**, 0 falhas |
| CI | 11/11 verde em todos os commits concluídos da onda; o `2ea7cae` falhou por um teste oscilante (causa corrigida no E3-4) e por um aviso de segurança novo do `engine.io` (corrigido no SEG-02); os dois últimos ainda rodavam ao fechar este relatório |

## 1. Critérios de aprovação

| Critério do plano | Situação |
|---|---|
| 7 módulos obrigatórios, ida e volta sem perda, formato real | ✅ `sincronizacao-dois-perfis.spec.js`: 8 módulos × 8 cenários = 78/78. O formato de cada um foi conferido contra o código que grava a chave; o próprio teste tinha 3 formatos errados, corrigidos (etiquetas é objeto, não lista — E3-2b; tarefas é lista, não mapa — E3-9; configuração do Autopilot tem as chaves de `PERSISTED_KEYS` — E3-2c). CRM e Tarefas têm uma 2ª sincronização própria, testada com o código real (`crm-modulo-ida-e-volta.spec.js` 4/4, `tarefas-modulo-ida-e-volta.spec.js` 4/4). |
| Atualização sem perder nada | ✅ Sem chave antiga em uso (§4). A 1ª sincronização depois de atualizar (sem "base") perdia contatos e membros — corrigido (E3-5); cenário 7: 16/16. A atualização não apaga nada: `initDefaultConfig` só preenche chave ausente e o `onInstalled` não limpa. |
| Ciclo com dois perfis de Chrome | ✅ `audit/harness/sincronizacao-dois-chromes.js`: 17/17 (antes da E3: 9 falham). Evidência: `audit/evidencias/e3/dois-chromes-{antes-941de67,depois}.json`. |
| Edição simultânea / conflito documentado | ✅ Regras em §3; cenários 3 (adições), 4 (edições), 5 (relógio adiantado), 6 (mesmo milissegundo) e 8 (módulos ao mesmo tempo). |
| Exclusão propagando | ✅ Cenário 2 (8 módulos); no navegador real, B apaga e A não vê mais; CRM e Tarefas apagam também a cópia do servidor; conta inteira (LGPD): E3-1. |

## 2. O que foi feito

| Commit | Defeito | Prova (antes → depois) |
|---|---|---|
| `test(infra): E3-0` | Servidores de teste disputavam a mesma porta (EADDRINUSE intermitente — derrubou o CI do `6c99c2a`). | 5/5 rodadas verdes |
| `fix(lgpd): E3-1` | **P1 · LGPD (E2-F1).** Excluir a conta deixava dado pessoal em 52 tabelas, no disco (`data/recover`, índice de busca) e no cache de sessão. | `exclusao-de-conta-lgpd.spec.js`: 3 de 6 falham → 6/6 |
| `fix(sync): E3-2` | Etiquetas e respostas rápidas nunca desciam para o 2º computador (o `/status` devolve o nome do servidor — `crm_labels`, `templates` —, não a chave do mapa). | cenário 1: 2 de 7 falham → 7/7 |
| `fix(sync): E3-3` | O apagado voltava (7/7 módulos; em tarefas ainda nascia uma "tarefa" chamada `updatedAt`); adições simultâneas no CRM e na equipe: um lado engolia o outro; edições em itens diferentes eram desfeitas. → **junção em três vias** (§3). | cenários 2–4: 15 de 27 falham → 27/27; `merge3.spec.js` 22/22 (servidor e cópia da extensão) |
| `fix(sync): E3-4` | A "última sincronização" era a hora do **computador**, comparada com a do **servidor**: relógio adiantado → a gravação do outro era apagada sem conflito, ou nada mais descia; duas gravações no mesmo milissegundo → a 2ª apagava a 1ª. | cenários 5–6: 21–23 de 48 falham por rodada → 48/48 em 5 rodadas |
| `fix(sync): E3-5` | 1ª sincronização depois de atualizar (sem base): a junção antiga trocava a lista inteira de contatos/membros — `["contact_1","remoto_b_118"]`, sumia o local; ou `["contact_1","local_a_141"]`, sumia o do outro. | cenário 7: 4 de 14 falham → 14/14 |
| `fix(crm): E3-6` | **P0.** Abrir o painel **apagava o CRM do navegador**: o `crm.js` sincronizava antes de ler o local (enviava lista vazia) e adotava a cópia do servidor — `{contacts:[], deals:[], activities:[]}` na 1ª abertura; com o servidor em dia, observações, empresa e atividades sumiam a cada abertura; contato apagado voltava. | `crm-modulo-ida-e-volta.spec.js`: 4 de 4 falham → 4/4 |
| `fix(crm): E3-7` | A página avulsa do CRM, ao salvar, apagava as atividades e as preferências das etiquetas, adotava a cópia do servidor (sem observações; apagado de volta) e não apagava no servidor. | `crm-pagina-preserva.test.js`: 3 de 4 falham → 4/4 |
| `fix(tarefas): E3-8` | **P0.** O mesmo do E3-6 nas Tarefas: abrir o painel apagava as tarefas; prazo, contato e lembrete sumiam. | `tarefas-modulo-ida-e-volta.spec.js`: 4 de 4 falham → 4/4 |
| `fix(tarefas): E3-9` | Tarefa criada pela ação rápida do WhatsApp **sumia** (gravava mapa sobre a lista da tela); o mapa antigo quebrava a tela; o marcador no chat ignorava as tarefas da tela. | `tarefas-formato-unico.test.js`: 4 de 4 falham → 4/4 |
| `fix(sync): E3-10` | Telas com cópia velha na memória (Tarefas, Equipe, Equipe/papéis, Autopilot) não viam o que a restauração trazia e o apagavam na próxima gravação — que a junção em três vias leva aos outros computadores como exclusão. **O Autopilot seguia respondendo a conversa bloqueada no outro computador** até recarregar. | `telas-ouvem-armazenamento.test.js`: 5 de 5 falham → 5/5 |
| `fix(sync): E3-11` | A equipe cadastrada na tela "Sistema de Equipe" (`whl_team_simple_v1`) não chegava ao outro computador — o mapa levava `whl_team_system_v1`, que é outra coisa (papéis do copiloto). | 9 de 71 falham (todos de `team_simple`) → 71/71 |
| `fix(sync): E3-12` | Gravar duas coisas juntas (contato e tarefa) deixava a 2ª sem subir até o ciclo de 1 min: o envio desistia quando outro estava em andamento. Achado no ciclo com dois Chromium. | cenário 8: 7 de 7 falham → 78/78; Chromium real: 7 de 17 falham → 17/17 |
| `test(sync): E3-2b`, `E3-2c` | Formato real de etiquetas (objeto) e da configuração do Autopilot no teste. Com o formato real, etiquetas falhavam 8 de 9 cenários no código anterior à E3-3. | 62/62 e 78/78 |
| `fix(deps): SEG-02` | Fora da onda: aviso novo do `engine.io` < 6.6.12 (GHSA-v775-f652-7rv6, DoS no upgrade; versão corrigida de 19/11) bloqueou o Security Gate do CI. 6.6.11 → 6.6.13 dentro da faixa do `socket.io`. | audit-gate exit 1 → 0; smoke 41/41; handshake e websocket conferidos no servidor real |
| `fix(ext): LGP-01b` | Fora da onda: instalada pela loja, o service worker ainda gravava `http://localhost:3000` como servidor (CRM, tarefas e assinatura leem essa chave). | `sw-url-padrao.test.js`: 1 de 3 falha → 3/3 |

## 3. Comportamento de conflito (documentado)

- **Unidade:** o módulo inteiro (uma chave do `chrome.storage`) por conta. A versão é o `last_modified` do servidor, que **sempre cresce** (E3-4) — o relógio do computador não decide nada.
- **Base:** cada computador guarda `whl_sync_base_<módulo>`, o dado da última vez que ele e o servidor concordaram. Com ela, a junção sabe o que **cada lado** mudou.
- **Regras da junção em três vias** (`whatshybrid-backend/src/utils/merge3.js` e a cópia em `data-sync-manager.js`, testadas juntas):
  1. só um lado mudou → vale a mudança;
  2. os dois mudaram itens ou chaves diferentes → soma;
  3. apagado de um lado e intocado do outro → sai;
  4. apagado de um lado e **editado** do outro → a edição fica (não perde dado);
  5. o mesmo valor mudado dos dois lados → vale quem envia por último.
- **Identidade de item** nas listas: `id`, `key`, `trigger` (respostas rápidas), `chatId`, `phone`; valores simples pelo próprio valor (lista negra).
- **Sem base** (1º contato depois de atualizar, computador novo, extensão antiga): une tudo — nada some; no mesmo campo vale o que já está no servidor; nesse primeiro contato exclusões não propagam.
- **Quando sincroniza:** ao abrir o WhatsApp (restauração); 5 s depois de cada gravação (com outro envio em andamento, reagenda — E3-12); e a cada 1 min, todos os módulos. Sem a aba do WhatsApp aberta não há sincronização (o motor roda no content-bundle); o painel sozinho mostra o dado local.
- **Sessão única (LIC-02):** só um computador logado por vez. O "simultâneo" real é um computador que ficou desatualizado (ou sem internet) e volta — é o caso que os cenários 3–8 exercitam.
- **CRM e Tarefas** também espelham no servidor (`/api/v1/crm/sync`, `/api/v1/tasks/sync`) para recursos do servidor; essa cópia é parcial e **não substitui mais** o dado do navegador (E3-6/E3-8); apagar apaga lá também.
- **Telas ouvem o armazenamento** (E3-10): o que a restauração traz aparece sem recarregar e não é apagado pela próxima gravação.

## 4. Achados e observações

**Chaves antigas:** nenhuma em uso. O histórico do repositório (desde 02/06/2026) não tem versão que grave `whl_crm`, `whl_tasks` ou `whl_labels`, nem formato diferente para os módulos (`tasks.js`, `labels.js`, `quick-commands.js`, `team-system.js`: 1 commit; `crm.js`: só renomeação de marca). A migração `WHLMigrate` existe e é manual.

Observações (não corrigidas):
- **P2 · ações rápidas — etiquetas.** O menu de etiquetas lê `whl_labels` (nome antigo; ninguém grava) e mostra só as padrão; aplicar etiqueta grava em `whl_crm_contacts_v2`, que nenhuma outra tela lê (`quick-actions-injector.js:103`, `:268-275`). **NÃO VERIFICADO** em execução — leitura de código. Vai para a onda de telas.
- **P3 · espelho do servidor.** Um computador desatualizado cujo painel abre antes da aba do WhatsApp restaurar pode reenviar um contato apagado em outro computador para o espelho (`/crm/sync` só insere/atualiza). Não volta mais ao navegador (E3-6); só o espelho, usado por recursos do servidor, fica com ele.
- **P3 · chave global no espelho.** `contacts.id` e `tasks.id` são chave primária global no servidor; os ids gerados no navegador (tempo + aleatório) só colidiriam entre contas por acaso — se colidirem, o `/crm/sync` daquela conta responde 500.
- **P3 · identidade da equipe.** `whl_team_system_v1` sincroniza `currentUser` (quem usa o computador); no próximo carregamento, o outro computador pode assumir essa identidade (o E3-10 impede no meio da sessão). **NÃO VERIFICADO** em execução.

## 5. Não verificado

- **WhatsApp Web real** — página simulada (`page.route`); nenhuma mensagem enviada. O roteiro com os números de teste fica para a E8.
- **Servidor de produção e Postgres** — servidor local, SQLite.
- **Queda de rede no meio de um envio** — coberto só em parte ("A envia primeiro" com o servidor indisponível no início; reagendamento do E3-12).
- **Os demais módulos do mapa** (histórico do Recover, memória e exemplos da IA, campanhas, configurações…) — usam a mesma junção, mas o formato real não foi conferido um a um.

## 6. Próxima onda

E4 — IA: inclui a remoção do campo de busca do Treinamento (#121) e a camada de identidade profissional (#122), com testes de chave real nos segmentos A–D (loja de roupas, clínica odontológica, imobiliária, prestador de serviços), todas as personas, sugestão e autopiloto, antes × depois.
