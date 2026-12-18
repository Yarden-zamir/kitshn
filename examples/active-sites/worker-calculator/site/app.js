import { requestTotal } from "./calculator.js";

const form = document.querySelector("form");
const button = form.querySelector("button");
const input = form.querySelector("input");
const output = form.querySelector("output");
const ready = "Your total will appear here.";
form.addEventListener("submit", (event) => event.preventDefault());
try {
  const { default: kitshn } = await import("/_kitshn/sdk.js");
  output.value = ready;
  button.disabled = false;
  input.oninput = () => {
    output.value = ready;
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    const quantities = input.value.split(",").map((part) => (/^\d+$/.test(part.trim()) ? Number(part) : NaN));
    button.disabled = input.readOnly = true;
    output.value = "Waiting for the calculator…";
    try {
      const total = await requestTotal(kitshn, { quantities });
      output.value = total + (total === 1 ? " item" : " items");
    } catch (error) {
      output.value =
        error.status === 403
          ? "You need use access to run this calculation."
          : error.status
            ? "The calculator is unavailable. Try again."
            : error.message;
    } finally {
      button.disabled = input.readOnly = false;
    }
  };
} catch {
  output.value = "Open this page on an Active Site to use the calculator.";
}
