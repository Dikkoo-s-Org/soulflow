import type { MetricName, TrialEvidenceInput, TrialRound } from "./contracts.mts";
import { type Alias, present, identity } from "./evidence.mts";

const centsPerCurrencyUnit = 100;

function costInCents(value: number) {
  // CNY 和 USD 均按样本四舍五入到分，按十进制数位判断半分进位。
  if (value < 0.005) return 0;
  if (value > Number.MAX_SAFE_INTEGER / centsPerCurrencyUnit) return Infinity;
  const [whole, fraction = ""] = String(value).split(".");
  const cents = Number(fraction.padEnd(2, "0").slice(0, 2));
  const roundUp = Number(fraction[2] ?? "0") >= 5;
  return Number(whole) * centsPerCurrencyUnit + cents + Number(roundUp);
}

type Decimal = { coefficient: bigint; exponent: number };

function decimalFromNumber(value: number): Decimal {
  // 按输入数值的十进制表示累加，避免样本顺序影响退化判断。
  const [significand = "0", scientificExponent = "0"] = String(value).split("e");
  const [whole = "0", fraction = ""] = significand.split(".");
  return { coefficient: BigInt(whole + fraction), exponent: Number(scientificExponent) - fraction.length };
}

function addDecimals(left: Decimal, right: Decimal): Decimal {
  const exponent = Math.min(left.exponent, right.exponent);
  const leftCoefficient = left.coefficient * 10n ** BigInt(left.exponent - exponent);
  const rightCoefficient = right.coefficient * 10n ** BigInt(right.exponent - exponent);
  return { coefficient: leftCoefficient + rightCoefficient, exponent };
}

function decimalToNumber({ coefficient, exponent }: Decimal, divisor = 1) {
  const denominator = BigInt(divisor);
  const value = coefficient % denominator === 0n
    ? Number(`${coefficient / denominator}e${exponent}`)
    : Number(`${coefficient}e${exponent}`) / divisor;
  return value === 0 ? 0 : value;
}

function trialMetric(round: TrialRound | undefined, name: MetricName, alias: Alias) {
  const problems = new Set<string>();
  const units: Record<MetricName, readonly string[]> = {
    interventions: ["count"], rework: ["count", "minutes"], totalCost: ["CNY", "USD"], quality: ["score", "percent"],
  };
  let definition: string | null = null, unit: string | null = null, direction: "higher" | "lower" | null = null;
  let sum = 0;
  let decimalSum: Decimal | undefined;
  if (!round?.samples.length) problems.add("missing-samples");
  const observations = (round?.samples ?? []).map(sample => {
    const metric = sample.metrics[name];
    const sampleId = round ? alias("sample", identity(round.id, round.repository, sample.id)) : null;
    if (!metric || !present(metric.evidence) || !present(metric.definition)) {
      problems.add("missing-metric-evidence");
      return { sample: sampleId, value: null, evidence: null };
    }
    const expectedDirection = metric.direction ?? (name === "quality" ? "higher" : "lower");
    const valid = units[name].includes(metric.unit) && Number.isFinite(metric.value) && metric.value >= 0
      && (metric.unit !== "count" || Number.isSafeInteger(metric.value))
      && (metric.unit !== "percent" || metric.value <= 100)
      && (expectedDirection === "lower" || (name === "quality" && expectedDirection === "higher"));
    if (!valid) problems.add("invalid-metric-or-unit");
    const complete = name === "totalCost" ? metric.complete === true : metric.complete !== false;
    if (!complete) problems.add(name === "totalCost" ? "incomplete-cost" : "incomplete-metric");
    const currentDefinition = alias("definition", metric.definition);
    if (definition !== null && (definition !== currentDefinition || unit !== metric.unit || direction !== expectedDirection)) {
      problems.add("inconsistent-metric-definition");
    }
    if (valid && complete) {
      definition = currentDefinition;
      unit = metric.unit;
      direction = expectedDirection;
      if (metric.unit === "minutes" || name === "quality") {
        const decimal = decimalFromNumber(metric.value);
        decimalSum = decimalSum ? addDecimals(decimalSum, decimal) : decimal;
      } else {
        sum += name === "totalCost" ? costInCents(metric.value) : metric.value;
      }
    }
    return { sample: sampleId, value: valid && complete ? metric.value : null,
      evidence: alias("evidence", metric.evidence) };
  });
  const total = decimalSum ? decimalToNumber(decimalSum) : sum;
  if (!Number.isFinite(total) || ((unit === "count" || name === "totalCost") && !Number.isSafeInteger(total))) {
    problems.add("metric-overflow");
  }
  const aggregation = name === "quality" ? "mean" : "sum";
  const divisor = aggregation === "mean" ? observations.length : 1;
  let aggregate: number | null = null;
  if (!problems.size) aggregate = decimalSum ? decimalToNumber(decimalSum, divisor) : total;
  const value = aggregate !== null && name === "totalCost" ? aggregate / centsPerCurrencyUnit : aggregate;
  return { aggregate, decimalSum, divisor, summary: { value, unit, definition, direction, aggregation, observations, problems: [...problems] } };
}

export function compareMetrics(input: TrialEvidenceInput, alias: Alias, problems: ReadonlySet<string>) {
  function compare(name: MetricName) {
    const { aggregate: beforeValue, decimalSum: beforeSum, summary: before } = trialMetric(input.baseline, name, alias);
    const { aggregate: afterValue, decimalSum: afterSum, divisor, summary: after } = trialMetric(input.trial, name, alias);
    const reasons = new Set([...problems, ...before.problems, ...after.problems]);
    if (before.definition !== after.definition) reasons.add("mismatched-metric-definition");
    if (before.unit !== after.unit) reasons.add("mismatched-unit");
    if (before.direction !== after.direction) reasons.add("mismatched-direction");
    let delta: number | null = null;
    let degraded: boolean | null = null;
    if (!reasons.size && beforeValue !== null && afterValue !== null) {
      let change: number | bigint;
      if (beforeSum && afterSum) {
        // 样本配对保证两轮质量均分的分母相同，直接比较总分差的符号。
        const difference = addDecimals(afterSum, { ...beforeSum, coefficient: -beforeSum.coefficient });
        change = difference.coefficient;
        delta = decimalToNumber(difference, divisor);
      } else {
        delta = (afterValue - beforeValue) / (name === "totalCost" ? centsPerCurrencyUnit : 1);
        change = delta;
      }
      degraded = before.direction === "higher" ? change < 0 : change > 0;
    }
    return { before, after, delta, degraded, problems: [...reasons] };
  }
  return { interventions: compare("interventions"), rework: compare("rework"),
    totalCost: compare("totalCost"), quality: compare("quality") };
}
