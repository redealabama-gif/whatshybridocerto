'use strict';

/**
 * Mês DA ASSINATURA anual (E1-7).
 *
 * A cota do anual é mensal: 12 meses pagos = 12 cotas. Ela conta pelo
 * aniversário da compra, não pelo calendário — pelo calendário, quem paga no
 * dia 15 recebia a cota do pagamento e outra na madrugada seguinte (mesmo mês,
 * outra chave), e ainda uma cota cheia no mês em que o período termina.
 *
 * O período vai do DIA (UTC) de `fim` − 12 meses até `fim`
 * (workspaces.annual_period_end). O mês k começa à 00:00 UTC do k-ésimo
 * aniversário mensal — o cron roda de madrugada e renova no próprio dia.
 * Aniversário num dia que o mês não tem (31 em fevereiro) cai no último dia.
 */

function somaMeses(data, meses) {
  const d = new Date(data.getTime());
  const dia = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + meses);
  const ultimoDia = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(dia, ultimoDia));
  return d;
}

/** Mês da assinatura em que `agora` cai: 0–11 no período; < 0 antes de começar; 12 no último dia. */
function mesDaAssinaturaAnual(fimIso, agora = new Date()) {
  const fim = new Date(fimIso);
  const inicio = somaMeses(
    new Date(Date.UTC(fim.getUTCFullYear(), fim.getUTCMonth(), fim.getUTCDate())),
    -12
  );
  let k =
    (agora.getUTCFullYear() - inicio.getUTCFullYear()) * 12 +
    (agora.getUTCMonth() - inicio.getUTCMonth());
  if (somaMeses(inicio, k).getTime() > agora.getTime()) k -= 1;
  return k;
}

/** Chave de idempotência da cota do mês `k` do período que termina em `fimIso`. */
function chaveCotaAnual(workspaceId, fimIso, k) {
  return `anual:${workspaceId}:ate-${String(fimIso).slice(0, 10)}:m${k}`;
}

module.exports = { somaMeses, mesDaAssinaturaAnual, chaveCotaAnual };
