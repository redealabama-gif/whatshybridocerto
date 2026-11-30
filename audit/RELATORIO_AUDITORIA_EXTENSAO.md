# Auditoria geral da extensão — persistência e funcionamento

Escopo: extensão. A página de vendas não foi tocada.

Tudo aqui é medido. Onde não deu para medir, está escrito **NÃO VERIFICADO**.

---

## A. Auditoria de persistência

### O achado principal: o sync apontava para chaves que módulo nenhum grava

Os módulos migraram para nomes de chave com sufixo (`_v1`/`_v2`) e o
`SYNC_MODULES` do `data-sync-manager.js` ficou nos nomes antigos. O sync subia
e baixava **chave vazia**: nada quebrava, nada avisava, e o dado só existia na
máquina onde foi criado.

`whl_crm_data` **não aparecia em nenhum outro arquivo do projeto.**

| Módulo | Mapa (errado) | Chave real |
|---|---|---|
| crm | `whl_crm_data` | `whl_crm_v2` |
| labels | `whl_labels` | `whl_labels_v2` |
| quick_replies | `whl_quick_replies` | `whl_quick_commands_v1` |
| recover_history | `whl_recover_history` | `whl_recover_history_v2` |
| ai_memory | `whl_ai_memory` | `whl_memory_system` |
| smart_templates | `whl_smart_templates` | `whl_smart_replies_v2` |

Ou seja: **CRM e Respostas rápidas — persistência obrigatória pela sua
classificação — não atravessavam troca de computador**, apesar de todo o
maquinário de sincronização existir e a interface não dar sinal de erro.

### Módulos obrigatórios que estavam fora do sync

| Módulo | Chave | Por que importa |
|---|---|---|
| Equipe | `whl_team_system_v1` | cinco integrantes cadastrados viravam zero em outra máquina |
| Autopiloto (configuração) | `whl_autopilot_config` | autonomia, horário, limites, confiança mínima |
| Autopiloto (lista de exclusão) | `whl_autopilot_blacklist` | **a mais sensível**: perdê-la não é perder configuração, é o autopiloto passar a responder quem o dono mandou não responder |

### Situação por módulo

| Módulo | Classificação do dono | Antes | Depois |
|---|---|---|---|
| CRM | obrigatória | **só local** (chave errada) | sincroniza |
| Tarefas | obrigatória | já sincronizava | mantido |
| Equipe | obrigatória | **só local** (fora do mapa) | sincroniza |
| Respostas rápidas | obrigatória | **só local** (chave errada) | sincroniza |
| Etiquetas (CRM) | obrigatória | **só local** (chave errada) | sincroniza |
| IA — exemplos de treino | obrigatória | já sincronizava | mantido |
| IA — memória | obrigatória | **só local** (chave errada) | sincroniza |
| IA — feedback 👍/👎 | obrigatória | já sincronizava | mantido |
| Autopiloto — config e lista | obrigatória | **só local** (fora do mapa) | sincroniza |
| Base de conhecimento | obrigatória | sincroniza por rota própria (`/api/v1/knowledge/sync`) | mantido |
| Recover — histórico | não obrigatória | chave errada | corrigido, sem mudar o volume capturado |
| Disparo / Extrator / Grupos | não obrigatória | temporário, local | mantido local, como você definiu |

Medido pela matriz: **antes 16 chaves no sync, 9 delas mortas; agora 19, com
15 vivas.** As 4 restantes (`whl_campaigns`, `whl_settings`,
`whl_conversation_memory` e `_stats`) são entradas para dados que a versão
atual não produz — sincronizam vazio, inofensivo, e ficam listadas no teste
para não se misturarem com as de verdade.

### Teste de troca de computador — **aprovado**

`audit/harness/persistencia-duas-maquinas.js`, contra o backend real, pelas
mesmas rotas que o `DataSyncManager` usa, com o mapa de módulos lido do
próprio código. "Máquina A" e "máquina B" são dois clientes HTTP sem nada em
comum além da conta: nenhum `chrome.storage`, nenhum IndexedDB, nenhum
localStorage compartilhado.

**25 verificações, 0 falhas:**

- 7 módulos obrigatórios subiram de A e foram recuperados em B (crm, tasks, labels, quick_replies, team, autopilot_config, autopilot_blacklist);
- alteração feita em A aparece em B;
- a conta 2 **não enxerga** nada da conta 1 em nenhum dos 7 módulos;
- a conta 2 gravando no mesmo módulo **não destrói** o dado da conta 1;
- sair da extensão e entrar de novo **não apaga** o dado remoto.

Nenhuma mudança foi necessária no backend: `POST /api/v1/sync/:module` é rota
genérica, isolada por `user_id` em `sync_data`, e aceita qualquer nome de
módulo.

---

## B. Auditoria funcional

| Módulo / tela | Resultado | Como foi testado |
|---|---|---|
| Painel — principal | APROVADO | abre limpa, 13 botões, 2 campos |
| Disparo (principal) | APROVADO | varredura de telas + clique em todo controle |
| Extrator | APROVADO | abre limpa, 6 botões, 3 campos |
| Recover | APROVADO | abre limpa, 10 botões, 5 campos |
| Configurações | APROVADO | abre limpa, 8 botões, 7 campos |
| Backup | APROVADO | abre limpa, 5 botões, 11 campos |
| CRM (painel) | APROVADO | abre limpa, 17 botões |
| CRM (página) | APROVADO | `crm/crm.html` abre limpa |
| Tarefas | APROVADO | abre limpa, 5 botões |
| IA | APROVADO | abre limpa, 3 botões, 4 campos |
| Autopiloto | CORRIGIDO E APROVADO | ver nota abaixo |
| Backend | APROVADO | abre limpa, 7 botões |
| Equipe | APROVADO | abre limpa, 4 botões, 4 campos |
| Grupos | APROVADO | abre limpa, 6 botões |
| Respostas rápidas | APROVADO | abre limpa |
| SAPL | APROVADO | abre limpa, 4 botões |
| Treinamento (`training.html`) | APROVADO | varredura de botões |
| Popup do ícone | REMOVIDO | não existe mais, por decisão sua |

**17 de 17 telas abrem sem erro de script. 179 controles clicados, 0 mortos.**

### Nota sobre o Autopiloto

`➕ Adicionar chat atual à lista` (`ap_add_current_to_blacklist`) aparecia como
botão morto em **1 de cada 4 execuções**. Investigado: o handler está íntegro e
dá retorno por `addLogEntry` nos quatro caminhos possíveis. O que acontecia é
que ele faz **duas** idas e voltas assíncronas até o content script da aba do
WhatsApp (`getActiveChat` e depois `addToBlacklist`), e o harness julgava em
500 ms. Era **falha do teste, não do botão** — o harness agora dá uma segunda
chance de 1,5 s antes de declarar morto. Botão realmente morto continua sendo
pego.

---

## C. Alterações técnicas

| Arquivo | Mudança |
|---|---|
| `modules/data-sync-manager.js` | 6 `localKey` corrigidos; 3 módulos obrigatórios adicionados ao mapa |
| `tests/unit/sync-chaves-reais.test.js` | **novo** — trava a classe inteira do bug |
| `audit/harness/persistencia-matriz.js` | **novo** — cruza toda chave `whl_*` gravada com o mapa de sync |
| `audit/harness/persistencia-duas-maquinas.js` | **novo** — troca de máquina e isolamento, contra o backend real |
| `audit/harness/botoes-extensao.js` | segunda chance antes de declarar botão morto |
| `audit/harness/extensao-varredura.js` | deixa de abrir o popup removido; passa a exigir que ele continue inexistente |

**Backend: nenhuma alteração.**

---

## D. Testes de integração

| | |
|---|---|
| Telas varridas | 17, todas abrem limpas |
| Controles clicados | 179, 0 mortos |
| Verificações de persistência/isolamento | 25, 0 falhas |
| Testes da extensão (`tests/run-all.js`) | 220, 0 falhas |
| Testes do backend (`jest`) | 362 em 60 suítes, 0 falhas |
| Bundles | reconstruídos, `verify:bundles` em sincronia (134 fontes) |

---

## E. Pendências — o que **não** foi verificado

1. **NÃO VERIFICADO: WhatsApp Web real com contas reais.** Não há sessão do
   WhatsApp neste ambiente e a regra permanente do projeto proíbe enviar
   mensagem real. Tudo que depende do WhatsApp de verdade — disparo chegando
   ao destino, CSV produzindo envio, anexos chegando, extração conferindo com
   a tela, Recover capturando apagada/editada, download de status, ocultar
   "digitando" — está **NÃO TESTADO** na prática. O roteiro é
   `audit/ROTEIRO_TESTE_WHATSAPP_REAL.md` e é seu.

2. **NÃO VERIFICADO: a sincronização ponta a ponta dentro do navegador.**
   O que foi provado é que o backend guarda e devolve corretamente por conta,
   e que o mapa agora aponta para as chaves certas. O ciclo completo
   (extensão grava → `DataSyncManager` sobe → outra máquina baixa e a UI
   mostra) não foi executado com duas instâncias de Chrome.

3. **Conflito de edição simultânea.** O backend mescla por `mergeData` com
   `last_modified`. Não exercitei duas máquinas gravando no mesmo instante —
   não sei afirmar que não há sobrescrita silenciosa nesse caso.

4. **4 entradas do sync sem produtor** (`whl_campaigns`, `whl_settings`,
   `whl_conversation_memory`, `_stats`). Sincronizam vazio. Vale decidir se
   são resíduo ou se algum módulo deveria estar gravando nelas — em
   particular `whl_settings`, já que "Configurações" é obrigatória na sua
   classificação e hoje cada tela guarda a sua própria chave.

5. **43 chaves seguem só locais.** A maioria é cache, estado de sessão e
   preferência de UI, e pela sua classificação está certo assim. A lista
   completa sai de `node audit/harness/persistencia-matriz.js`.

6. **Isolamento é por `user_id`, não por workspace.** Para assinatura
   individual está correto. Se um dia dois membros da mesma equipe precisarem
   ver o mesmo CRM, isso é mudança de modelo, não ajuste.

7. **Pendência antiga, de dono:** a chave mestra em
   `modules/subscription-manager.js:207` precisa sair antes do go-live.
