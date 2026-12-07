// Host entry: демон bb запускает его на каждой машине по запросу сервера.
// Учётные данные DSH, Antigravity и Qwen читаются здесь и не покидают машину.
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { collectAntigravityReport } from "./antigravity.js";
import { hostContract } from "./contract.js";
import { collectDshReport } from "./dsh.js";
import { collectQwenReport } from "./qwen.js";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    readDsh: async (_input, context) => collectDshReport(context.signal),
    readAntigravity: async (_input, context) =>
      collectAntigravityReport(context.signal),
    readQwen: async (input, context) =>
      collectQwenReport(context.signal, { forceProfile: input.forceProfile }),
  },
});
