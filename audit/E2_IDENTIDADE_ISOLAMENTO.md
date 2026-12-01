# E2 — Identidade, sessão e isolamento entre contas

Onda 2 do plano de auditoria pré-deploy. Escopo: login, 2FA, recuperar senha, sessão única da extensão, limite de tentativas atrás do Caddy, renovação do JWT, logout — e **isolamento entre contas em todas as rotas**, não só no `/sync`.

**Nível de evidência: N2** — routers, banco SQLite (migrations) e JWT reais; navegador real (Chromium) para o E2-5.

## Resumo

| | |
|---|---|
| Matriz de isolamento | **420 rotas** (todas as `app.use('/api…')` do `server.js`), 46 tabelas semeadas, A se vê em 50 rotas GET, B faz 2.146 escritas com os ids de A → **0 vazamentos** depois das correções |
| Correções | **4 defeitos de isolamento/segurança** (E2-2 a E2-5), um deles **P0** |
| Suíte do backend | 69 suítes / 458 testes (fim da E1) → **74 suítes / 486 testes**, 0 falhas · CI 11/11 verde em todos os commits da onda (o último ainda rodando ao fechar este relatório) |
| Fluxos de conta | já com prova N2 na suíte (cadastro, login, renovação com rotação e detecção de reuso, recuperar senha, 2FA, sessão única da extensão, limite por cliente atrás do Caddy) — reexecutados, todos verdes |
| Para a E3 | **E2-F1 (P1, LGPD)** — excluir a conta deixa dado pessoal em 40+ tabelas e no disco |

## 1. Critérios de aprovação

| Critério do plano | Situação |
|---|---|
| Zero vazamentos na matriz rotas × duas contas | ✅ 0 de 166 rotas GET; 0 linhas de A alteradas por 2.146 escritas de B; nada de A sumiu; A não vê nada de B. Uma exceção documentada (§4, telemetria global por desenho). |
| A matriz prova alguma coisa | ✅ Controle positivo: A se vê em 50 rotas (mínimo exigido no teste: 40). Contra o código de antes da E2, a matriz **falha** com exatamente os achados E2-2, E2-3 e E2-4. |
| Fluxos de conta com prova N2 | ✅ Testes existentes, todos verdes (§3). |

## 2. O que foi feito

| Commit | Defeito | Prova |
|---|---|---|
| `fix(security): E2-2` | **P0.** O Recover gravava e lia as mensagens apagadas pelo `userId` que vinha **na requisição**, antes do usuário do token. Qualquer conta lia o histórico de outra com `GET /api/v1/recover/history?userId=<id>` — e por **prefixo**, sem nem saber o id —, e sobrescrevia o histórico da vítima. A rota antiga `/api/recover/*` também **apagava** o de outra. | integração nova: antes 5 de 6 falham (B lê `{"chatId":"5511…@c.us","body":"…mensagem apagada da conta A"}`) · depois 6/6 |
| `fix(security): E2-3` | Sessões do Autopilot (`/api/v1/autopilot/sessions*`) sem dono: qualquer conta lia, iniciava, pausava, apagava e mexia na lista negra da sessão de outra; `POST /cleanup {maxAgeMs:0}` limpava as de todos. Sem cliente hoje. | antes 6 de 7 falham · depois 7/7 |
| `fix(security): E2-4` | 111 rotas do SmartBot (`/smartbot`, `/smartbot-extended`, `/smartbot-ai-plus`) com **estado único para todas as contas**, `POST /smartbot/reset` apagando tudo de todos e chamadas ao LLM sem trava de plano. Sem cliente hoje → ficam só para o admin do serviço. | antes 6 de 7 falham (A lê `"CANARIOB gravado por B"` no contexto da própria conversa) · depois 7/7 |
| `test(security): E2-1` | — (matriz de isolamento) | 3/3 em ~13 s; contra o código antigo, falha com os 3 achados acima |
| `fix(security): E2-5` | **E0-F3.** `api-docs.html` (mesma origem do painel, onde fica o token) rodava `swagger-ui-dist@5` da CDN sem versão exata nem SRI. | teste novo: antes 3 falhas · depois 5/5 · navegador: renderiza com 17 operações e 0 erros; contraprova com hash adulterado → o navegador bloqueia |

## 3. Fluxos de conta (reexecutados)

Cobertos por testes que já existiam e continuam verdes: cadastro, e-mail duplicado, senha curta, login certo/errado, **renovação do token com rotação e detecção de reuso** (`auth.routes.spec.js`); recuperar senha com token de uso único, expiração e sem revelar quem tem conta, **2FA** ativar → login em 2 passos → desativar (`conta-fluxos.spec.js`); **sessão única da extensão** — o 2º computador derruba o 1º, o painel do site não derruba nem é derrubado (`extension-single-session.spec.js`); **limite de tentativas por cliente atrás do Caddy** e bloqueio por e-mail (`login-limit-per-client.spec.js`).

## 4. Achados e observações

**E2-F1 · P1 · LGPD — excluir a conta deixa dado pessoal para trás.** `POST /api/v1/me/delete-account` (`me.js:106-170`) anonimiza 4 tabelas (usuário, workspace, contatos, conversas) e revoga os tokens. Das **51 tabelas** com dado por conta, continuam intactas, entre outras: `chat_memories` (telefone, resumo e fatos sobre os contatos), `campaigns.target_contacts`, `sync_data` (tudo o que a extensão sincroniza), `training_examples` e `ai_conversations` (trechos de conversa), `memory_events`, `webhooks` (URL e segredo) — e os arquivos do Recover em `data/recover/` (mensagens apagadas de terceiros), que nenhuma rotina apaga. A política (`privacy.html:123-124`) promete anonimizar ou excluir. **Vai para a E3** ("exclusão propagando"), com o método do canário: semear tudo, excluir a conta, exigir que nada sobre fora das tabelas de retenção legal (faturas 5 anos, auditoria 12 meses — como a própria rota já informa).

Observações (não corrigidas):
- **P3 · telemetria global.** `GET /api/v1/telemetry/dashboard` devolve a qualquer conta logada a telemetria de seletores de todas (anônima, sem workspace, só técnica; a tela de admin escapa tudo). Global por desenho (`telemetry.js:153-156`); é a única exceção da matriz, com motivo escrito. Recomendo restringir ao admin, como `/selector-stats`.
- **P3 · logout.** O "Sair" do site não chama o backend (`futuristic.js:82-86`) e o token de acesso vale **7 dias** (`config/index.js:52`): depois de sair, o token continua válido se alguém o tiver copiado. O `/auth/logout` (só a extensão chama) apaga os tokens de renovação de **todas** as sessões; se o site passar a chamá-lo, a extensão cairia na renovação seguinte com "token reutilizado" e o cliente receberia um e-mail falso de atividade suspeita (medido numa sonda). Hoje sem efeito prático.
- **P3 · memória liberada a todo plano.** `checkSubscription('memory')` não está no mapa de recursos e o middleware libera o que não conhece (`subscription.js:224-227`): `/api/v1/memory` vale até no Free. São rotas de dados, sem custo de IA.

## 5. Não verificado

- **Postgres** — a matriz roda em SQLite (produção também).
- **Rotas fora de `/api`** (`/metrics`, `/webhooks` alternativos, estáticos) — fora da matriz; `/metrics` tem teste próprio.
- **Corpo de escrita de B** é um corpo genérico com os ids de A em todo campo de id; uma rota que exija um formato muito específico pode ter respondido 400 sem chegar à lógica (169 respostas 400 de 2.146).

## 6. Próxima onda

E3 — persistência com dados reais, começando pela E2-F1 (exclusão de conta propagando para todas as tabelas e para o disco).
