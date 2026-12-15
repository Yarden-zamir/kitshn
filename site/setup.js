// Keep the agent handoff identical on the home, enterprise and install pages.
const setupPrompt =
  "Guide me through https://kitshn.com/install/ one step at a time. If this chat renders HTML and CSS, use Kitshn’s warm white cards, dark outlines, offset shadows and yellow buttons for the wizard. Ask which OS I use and what I already have. Help me create a Cloudflare account and a free Zero Trust team if needed. Use workers.dev unless I choose my own domain. Explain account changes before I confirm. I’ll sign in, run the command, enter my token privately in the terminal and register a passkey. Never ask me for tokens, passwords or codes. Help me verify the Private Room and Cloudflare edge card, then ask what I want to build.";

for (const button of document.querySelectorAll("[data-agent-prompt], .code .copy")) {
  const label = button.textContent;
  let timer;
  button.addEventListener("click", async () => {
    const value = button.hasAttribute("data-agent-prompt")
      ? setupPrompt
      : button.parentElement.querySelector("code").textContent;
    try {
      await navigator.clipboard.writeText(value);
      button.textContent = "Copied ✓";
    } catch {
      window.prompt("Copy this text", value);
    }
    clearTimeout(timer);
    timer = setTimeout(() => (button.textContent = label), 2000);
  });
}
