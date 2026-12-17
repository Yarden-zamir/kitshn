import { createRoot } from "react-dom/client";
import { Board } from "./Board";
import { useMe } from "./client";

function App() {
  const me = useMe();
  if (!me.data) return me.error ? <p role="alert">{me.error.message}</p> : <p>Opening board…</p>;
  // A new account starts with an empty draft and the first page.
  return (
    <>
      {me.error && <p role="alert">{me.error.message}</p>}
      <Board key={me.data.principalId} me={me.data} />
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
