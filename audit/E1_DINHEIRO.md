# E1 — Dinheiro: do cadastro à renovação anual

Onda 1 do plano de auditoria pré-deploy. Escopo: cadastro → trial → plano → pagamento (mensal, anual, Business) → webhook → código da extensão → cota de respostas → renovação (incluindo o cron do anual) → inadimplência.

**Nível de evidência: N2.** Sem credenciais do Mercado Pago (nem sandbox), toda prova é com router, banco SQLite (migrations) e cron **reais**; só a rede do MP é dublê. Nada aqui foi testado contra o MP de verdade.

## Resumo

| | |
|---|---|
| Correções | **6 defeitos de dinheiro corrigidos** (E1-2 a E1-7), cada um com teste que falha antes e passa depois |
| Guardas novas | E1-1 (preço, cota e pacotes em 8 fontes) e E1-8 (limites por plano em 3 fontes), ambas com mutação |
| Suíte do backend | 362 testes no fim da E0 → **69 suítes / 458 testes**, 0 falhas · zero-dep 11/11 · cobertura 9/9 acima do piso |
| CI | 11/11 verde em cada push da onda (E1-3, E1-4, E1-5, E1-6, E1-7); o do E1-8 ainda rodava ao fechar este relatório |
| Depende de você | E0-F1 (ainda aberto), E1-F1, E1-F2, E1-F3 (§3) |

## 1. Critérios de aprovação

| Critério do plano | Antes | Depois |
|---|---|---|
| Nenhum caminho libera sem pagar | R$ 0,01 ativava o **Business** (E1-4) · valor recusado pela guarda **ainda dava a cota** (E1-4) · reaviso do mesmo pagamento **zerava o consumo** (E1-6) · anual dava **14 cotas por 12 meses** (E1-7) | Fechado nos caminhos testados |
| Nenhum caminho cobra sem liberar | Starter/Pro **anual pago certo era recusado** — cliente pagava e ficava em trial (E1-4) · anual virava **inadimplente no dia 30** e o código da extensão **expirava** (E1-5) | Fechado nos caminhos testados · **pendente E1-F1** (API do Business) |
| Os preços batem em todas as fontes | Sem guarda: divergiu 5× em novembro | E1-1: 23/23 (8 fontes) · E1-8: 13/13 (home, backend, extensão) |
| A cota renova certo em 13 meses simulados | 14 cotas; a cota do dia do pagamento era dada de novo na madrugada seguinte | E1-7: 12 cotas, 1 por mês da assinatura, nenhuma depois do fim |

## 2. O que foi feito

| Commit | Defeito | Prova |
|---|---|---|
| `test(billing): E1-1` | — (guarda) | Preço, cota e pacotes em home, cadastro, painel, ajuda, termos e extensão contra o backend: 23/23. Mutação (preço do Pro) → 9 falhas, uma por fonte. |
| `fix(billing): E1-2` | E-mail de fim de trial e de 1ª cobrança dizia **R$ 99,90 ao cliente Business**; o link cobrava R$ 299,90 | antes 2 casos Business falham · depois 6/6 |
| `fix(billing): E1-3` | E-mails de saldo em **tokens** ("3.840.000 tokens adicionados" a quem comprou 2.000 respostas) e "pacotes a partir de **R$ 19,00**", preço que não existe | antes 4 falham · depois 4/4 |
| `fix(billing): E1-4` | Guarda de valor do webhook com faixas fixas de Starter/Pro mensal: **anual pago recusado**, **Business sem validação** (R$ 0,01 ativava), e a recusa era ignorada (**cota concedida mesmo assim**) | integração nova: antes 10 de 18 falham · depois 18/18 · zero-dep 83/4 → 87/0 |
| `fix(billing): E1-5` | Vencimento sempre "+30 dias": no anual, fatura e **código da extensão valiam 30 dias** e o cron marcava quem pagou o ano como **past_due** no dia 30 | integração nova: antes 5 de 6 falham (dia 31: cron → `past_due`; validação → `403 CODE_EXPIRED`) · depois 6/6 |
| `fix(billing): E1-6` | **Reaviso do mesmo pagamento** (o MP avisa mais de uma vez) zerava o consumo do mês; no anual, empurrava o fim do período | integração nova: antes 3 de 4 falham (Pro com 500 respostas usadas → consumo 0) · depois 4/4 |
| `fix(billing): E1-7` | Anual renovava pelo **mês do calendário**, com chave diferente da do pagamento: cota dobrada no mês do pagamento + cota cheia no mês do fim = **14 cotas por 12 meses** | viagem no tempo de 13 meses (webhook + `runAll` 2×/dia + validação do código): antes 15 de 16 falham · depois 16/16 · unitário dos casos de calendário 6/6 |
| `test(billing): E1-8` | — (guarda) | Contatos, tarefas e disparo/dia: home × backend × extensão (carregada de verdade) 13/13. Mutações → 2 e 1 falhas. |

Todos os commits de correção trazem, na mensagem, a medição antes/depois e o que ficou de fora.

## 3. Depende de você

**E0-F1 · P1 — "cada resposta conta 1" × débito por token** (aberto desde a E0). Home (FAQ), Ajuda e Termos §6 prometem que cada resposta conta 1, independente do tamanho; o backend debita token real (`AIRouterService.js:612-622`). (a) debitar 1 resposta fixa (recomendo); (b) mudar o texto para "em média". Os dois mexem em texto aprovado ou em regra de cobrança — por isso não fiz sozinho.

**E1-F1 · P2 — Business vende "Acesso à API e webhooks", e a API não funciona.**
- As chaves criadas em `/api/v1/users/api-keys` (`server.js:441`) vão para a tabela `api_keys` (`routes/api-keys.js:83`), mas o `apiKeyAuth` procura a chave em outro lugar, `workspaces.settings.apiKey` (`middleware/auth.js:310-322`). Uma chave criada pelo cliente não autentica rota nenhuma.
- A rota de chaves não tem trava de plano (qualquer plano cria chaves).
- Opções: (a) tirar "Acesso à API e webhooks" do card do Business; (b) construir a API de verdade (escopo de produto, não de correção).

**E1-F2 · P2 — Fim do anual: a renovação oferecida é mensal.** No fim dos 12 meses, o cron gera o link de renovação com `createPreference` sem ciclo (`BillingLinkService.js:118`), ou seja, mensal (R$ 49,90 no Starter). Se o cliente paga, vira mensal, mas `billing_cycle` continua `annual` (só é gravado, nunca desfeito: `webhooks-payment-saas.js:825`) e o painel segue mostrando "(anual)". Decisão: renovar o anual como anual, ou oferecer os dois?

**E1-F3 · P2 — Cota esgotada: o cliente não recebe e-mail.** Listener e modelo existem (`emailListeners.js:100`, `EmailService.js`), mas o evento `tokens.exhausted` não é emitido em lugar nenhum. Ligar é mudança de comportamento (um e-mail novo para clientes) — por isso não fiz sem você.

## 4. Observações P3 (registradas, não corrigidas)

- **Pacote avulso sem conferência de valor** (`webhooks-payment-saas.js:692-715`). O preço da preferência vem do servidor (`billing.js:276`), então não há caminho conhecido para pagar menos; seria só defesa em profundidade, como a do plano.
- **Cupom no anual grava o preço errado na auditoria**: `original_amount` = preço mensal (`webhooks-payment-saas.js:261-262`), então o desconto registrado sai 0. Nada lê `coupon_redemptions` hoje.
- **Equipe sem limite em nenhum plano**: o Business vende "até 25 pessoas"; o único `maxUsers: 25` está em `LicenseService.js:52`, que nada carrega (`multi-tenant/tenant-manager.js` também não). Dá mais do que promete.
- **Free com micro-disparo na extensão**: `bulkMessages: 'limited'`, 5 contatos/dia (`subscription-manager.js:40`), enquanto a home lista "Disparo em massa" como bloqueado no Free (`index.html:3124`). Dá mais do que promete.
- **Travas da extensão sem quem chame**: `use_copilot` (`subscription-manager.js:1052`), mensagens/mídia/exportações por dia e campanhas (`feature-gate.js:68`). Não bloqueiam nada — nem o que é vendido.
- **Campanha de e-mail de engajamento falha todo dia**: consulta a coluna `w.subscription_started_at`, que nenhuma migration cria (`DripCampaignService.js:236-240`). Vai para a onda de e-mails (E6/E7).

## 5. Não verificado

- **N1 com o Mercado Pago** (sandbox ou produção): formato real dos avisos, quantas vezes o MP reavisa o mesmo pagamento (`payment.created`/`payment.updated`), `transaction_amount` real com cupom e PIX.
- **Stripe** (`webhooks-stripe.js`): fica desligado sem `STRIPE_SECRET_KEY`; não foi auditado nesta onda.
- **Suspensão no fim do anual com o relógio do banco**: o SQLite grava `past_due_since` com o relógio real, então a viagem no tempo não cobre a escada 1/3/7 → suspensão no fim do anual (ela tem teste próprio, fora do anual).
- **Postgres**: produção usa SQLite.

## 6. Próxima onda

E2 — identidade, sessão e isolamento (inclui E0-F3: `api-docs.html` com Swagger da CDN sem versão fixa nem SRI).
