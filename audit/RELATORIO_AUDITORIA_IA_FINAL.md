# Auditoria final — Sugestão de respostas e Autopiloto

Auditoria de pré-produção das duas funcionalidades de IA. Escopo exclusivo: IA.
A página de vendas não foi tocada.

Tudo aqui é medido. Onde não deu para medir, está escrito **NÃO VERIFICADO**.

---

## 1. Problemas encontrados

### P1 — O cliente desistia antes de o servidor terminar

**Onde:** `whatshybrid-extension/modules/backend-client.js` (prazo de 30 s em
toda requisição) contra `whatshybrid-backend/src/routes/ai-v2.js` (espera de
fila de 45 s) e `src/ai/providers/BaseProvider.js` (40 s por chamada).

**Causa:** a cadeia de prazos estava documentada no backend como
`provider(40s) < fila(45s) < proxy(50s)` e **esquecia o cliente**, que era o
elo mais curto. Resposta que chegasse entre 30 s e 45 s era concluída e **paga**
no servidor e descartada no cliente.

**Efeito:** na sugestão, erro na tela. No Autopiloto, pior: o módulo tinha a
própria corrida de 30 s (`smartbot-autopilot-v2.js`) e tratava o estouro como
falha → a conversa ia para revisão humana com uma resposta boa jogada fora.

### P2 — O estouro era repetido, e cobrava de novo

**Onde:** `backend-client.js`, bloco de retry da função `request`.

**Causa:** `AbortError` não tem `.status`, então escapava da lista de "não
repetir" e caía no retry com backoff exponencial.

**Medido:** uma única sugestão virava **6 requisições HTTP**, cada uma
refazendo no backend o classificador de intenção **e** a geração. Seis
execuções completas cobradas por algo que o usuário vê como um erro.

### P3 — O estouro marcava o backend como doente, e só recarregando voltava

**Onde:** `backend-client.js`, `handleBackendFailure()` / `attemptFailover()`.

**Causa:** todo `AbortError` contava como falha de saúde do backend. Três deles
disparavam o failover: backend marcado não saudável, troca de URL.

**Efeito:** é exatamente o **"recarrego a página e aí funciona"** relatado. O
estado ruim vivia em memória e só o reload limpava.

### P4 — Partida a frio na primeira mensagem

**Onde:** `whatshybrid-backend/src/ai/AIOrchestrator.js:211` (`_ensureIndexed`).

**Causa:** o índice semântico do conhecimento treinado é construído na
**primeira** mensagem, com espera de até 4 s **fora** do prazo de LLM. Num
workspace treinado a 1ª mensagem paga essa conta e as seguintes não — a outra
metade do "a primeira falha, a segunda funciona".

**Decisão:** o aquecimento **não** foi alterado. Com o teto de 35 s ele cabe no
orçamento. Fica medido e documentado.

### P5 — Fila cheia descartava mensagem em silêncio absoluto

**Onde:** `smartbot-autopilot-v2.js`, corte `state.queue.slice(-maxQueue)`.

**Causa:** o teto de 50 é proposital, mas o corte joga fora as **mais antigas**
— quem esperou mais é quem fica sem resposta — sem log, sem estatística e sem
evento.

---

## 2. Correções implementadas

| Arquivo | O que mudou |
|---|---|
| `whatshybrid-backend/src/routes/ai-v2.js` | Espera da fila 45 s → **35 s**, com a cadeia completa escrita no comentário |
| `whatshybrid-backend/src/ai/providers/BaseProvider.js` | Teto por chamada 40 s → **25 s** (são **duas** chamadas sequenciais por sugestão: com 40 s cada, uma sozinha já estouraria o teto) |
| `whatshybrid-extension/modules/backend-client.js` | `AI_REQUEST_TIMEOUT` de **40 s** só para `/api/v2/ai/process`; `request()` passa a aceitar prazo e política de retry por chamada; `retryOnTimeout:false` na IA; estouro de IA deixa de contar como falha de saúde do backend |
| `whatshybrid-extension/modules/smartbot-autopilot-v2.js` | A corrida de 30 s vira rede de segurança em **45 s**, acima do cliente; descarte por fila cheia passa a gerar log, estatística e evento |

**A cadeia agora é um contrato único, escrito nos dois lados:**

```
prazo de LLM 25s  <  teto do servidor 35s  <  cliente 40s  <  proxy 50s
```

Mexer num número sem mexer no outro recria o buraco — está dito no comentário.

**O que NÃO mudou, de propósito:** as rotas que não são de IA seguem com 30 s e
com retry; o piso anti-ban de 10 s entre conversas
(`AUTOPILOT_LIMITS.minDelayBetweenChats`); o aquecimento do índice; o teto de 50
da fila.

---

## 3. Testes executados

### Regressão (falham antes, passam depois)

`whatshybrid-extension/tests/unit/backend-client-ia-prazo.test.js` — carrega o
`backend-client.js` **real** num contexto `vm`. Antes da correção os três
falham com o número medido:

```
prazo de 30000 ms   |   6 requisições após o estouro   |   backend marcado doente
```

O quarto caso é controle: as rotas comuns continuam com 30 s e com retry.

`whatshybrid-extension/tests/unit/autopilot-fila-cheia.test.js` — módulo real.
Antes falha com *"a fila passou do teto e nenhum evento
autopilot:queue-overflow foi emitido — mensagens descartadas em silêncio"*.

### Autopiloto, cenários A–F

`audit/harness/autopilot-multichat.js` — WhatsApp Web simulado com 3 clientes,
fiel ao que o código usa de verdade: entrada por `EventBus 'message:received'`,
chat ativo por `#main [data-id]`, troca por `Store.Chat.find` +
`Store.Cmd.openChatAt`, envio por clique em `[data-testid="send"]`. Nada é
enviado a ninguém. A resposta do backend dublê **cita o chatId**, então resposta
trocada de conversa apareceria na hora.

| Cenário | Resultado |
|---|---|
| A — três clientes quase ao mesmo tempo | **4/4** — respondeu as 3, uma por conversa, nenhuma duplicada, nenhuma no chat errado |
| B — 2ª e 3ª chegam com a 1ª em processamento | **3/3** — não ficou preso no primeiro chat |
| C — mesmo cliente, segunda pergunta ligada | **3/3** — duas respostas, mesmo `chatId`, sem vazar |
| D — mensagem chega no meio do processamento | **3/3** — não se perdeu, sem duplicar |
| E — IA falha nas 2 primeiras chamadas | **3/3** — fila não parou, sem duplicadas, as que falharam foram para revisão humana |
| F — proteção contra resposta indevida | **3/3** — não responde a si mesmo, não entra em laço, desligado não responde |

**19 verificações, 0 falhas, em 3 execuções seguidas.**

### Orçamento do servidor sob provedor lento

`audit/harness/ia-orcamento.js` — rota real, provedor com atraso controlado
(`/__delay?ms=N`, acrescentado ao provedor falso nesta auditoria):

| Faixa | Duração | Chamadas ao provedor |
|---|---|---|
| provedor rápido (controle) | 0,4 s | 2 |
| 8 s por chamada | 13,0 s | 2 |
| 14 s por chamada | 25,0 s | 3 (prazo de LLM cortou) |
| 20 s por chamada | 5,0 s | 1 |

**4 faixas, 0 falhas** — o teto de 35 s se sustenta em todas.

### Suítes completas

| Suíte | Resultado |
|---|---|
| Backend (`jest`) | **362 testes, 60 suítes, 0 falhas** |
| Extensão (`tests/run-all.js`) | **217 testes, 0 falhas** |
| Bundles | reconstruídos, `verify:bundles` em sincronia (134 fontes) |

---

## 4. Resultado final

| Item | Veredito |
|---|---|
| Sugestão de respostas | **Aprovada** — a causa da falha intermitente foi encontrada, corrigida e travada por teste |
| Latência | **Aprovada** — resposta lenta não é mais confundida com falha; o servidor tem teto menor que o do cliente |
| Recuperação de falhas | **Aprovada** — cenário E; e o estouro deixou de envenenar a saúde do backend |
| Autopiloto | **Aprovado no simulado** — ver pendência 1 |
| Multiconversas | **Aprovado** — cenários A e B |
| Concorrência | **Aprovado** — cenários B e D |
| Contexto | **Aprovado** — cenário C |
| Integridade (chat certo) | **Aprovado** — nenhuma resposta no chat errado em nenhuma execução |
| Duplicidade | **Aprovado** — nenhuma resposta duplicada em nenhuma execução |
| Continuidade sem recarregar | **Aprovada** — P3 era a causa de precisar recarregar |
| Estabilidade | **Aprovada** — 3 execuções seguidas sem falha |

---

## 5. Pendências e limites

1. **NÃO VERIFICADO: WhatsApp Web real com contas reais.** Não há sessão do
   WhatsApp neste ambiente, e a regra permanente do projeto proíbe enviar
   mensagem real. Toda a validação do Autopiloto é com WhatsApp simulado, fiel
   ao DOM e aos mecanismos que o código usa. O passo real está em
   `audit/ROTEIRO_TESTE_WHATSAPP_REAL.md` e é do dono.

2. **Vazão do Autopiloto: uma resposta a cada ~10 s**, por causa do piso
   anti-ban entre conversas. Com 3 clientes simultâneos o terceiro espera
   ~20 s. É desenho, não defeito — mas é um número que o dono precisa conhecer
   antes de prometer tempo de resposta.

3. **Duas chamadas sequenciais ao provedor por sugestão** (classificador de
   intenção + geração). Dobra a latência e o custo. Dá para investigar se o
   classificador pode ser dispensado em mensagens óbvias, mas isso é decisão de
   produto e muda comportamento — não entrou nesta auditoria.

4. **Fila cheia ainda descarta.** O teto de 50 continua, e continua jogando fora
   as mais antigas. O que mudou é que agora aparece. Se o volume real exigir, o
   próximo passo é persistir a fila em vez de aumentar o teto.

5. **NÃO VERIFICADO: comportamento com Redis ligado.** O ambiente de auditoria
   roda com `REDIS_DISABLED=true` (caminho síncrono). Com Redis, a espera na
   fila entra **antes** do prazo de 25 s do orquestrador — o teto de 35 s cobre
   isso no papel, mas não foi medido com fila real.

6. **Pendência antiga, de dono:** a chave mestra em
   `modules/subscription-manager.js:207` precisa sair antes do go-live.
