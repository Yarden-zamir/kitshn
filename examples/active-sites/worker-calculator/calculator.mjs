// Shared by the Site and Worker. Always validate again on the receiving side.
export function calculate(input) {
  const values = input?.quantities;
  if (
    !Array.isArray(values) ||
    values.length < 1 ||
    values.length > 50 ||
    values.some((value) => !Number.isInteger(value) || value < 0 || value > 1000)
  ) {
    throw new Error("Enter 1 to 50 whole numbers between 0 and 1000.");
  }
  return { total: values.reduce((sum, value) => sum + value, 0) };
}

export async function requestTotal(kitshn, input) {
  calculate(input);
  const result = await kitshn.hook("calculate", input);
  if (
    result?.status !== "delivered" ||
    !Number.isInteger(result.upstreamStatus) ||
    result.upstreamStatus < 200 ||
    result.upstreamStatus >= 300
  )
    throw new Error("The calculator did not confirm delivery.");
  // Older Sites clip replies without a flag. Refuse a full buffer on those versions.
  if (typeof result.body !== "string" || result.truncated || result.body.length >= 2048)
    throw new Error("The calculator returned an incomplete answer.");
  let answer;
  try {
    answer = JSON.parse(result.body);
  } catch {
    throw new Error("The calculator did not return JSON.");
  }
  if (!Number.isInteger(answer?.total) || answer.total < 0 || answer.total > input.quantities.length * 1000)
    throw new Error("The calculator returned an invalid total.");
  return answer.total;
}
