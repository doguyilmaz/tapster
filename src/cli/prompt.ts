import { createInterface } from "node:readline";

export function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
        if (s.includes(question)) process.stdout.write(question);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

// An empty answer takes yes.
export async function askYes(question: string, yes = true): Promise<boolean> {
  const answer = (await ask(question)).toLowerCase();
  return answer === "" ? yes : answer === "y" || answer === "yes";
}
