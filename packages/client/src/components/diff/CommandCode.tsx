import { useTokenizedLines } from "../../diff/highlight.js";
import { cn } from "../../lib/utils.js";

/** A shell command rendered with the same validated tokenizer used by file diffs. */
export function CommandCode({ command, language, className }: { command: string; language: string; className?: string }) {
  const lines = command.split(/\r?\n/u);
  const tokens = useTokenizedLines(lines, language);
  return (
    <pre className={cn("min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]", className)} data-command-code>
      <code>
        {tokens === null
          ? `$ ${command}`
          : <>{"$ "}{tokens.map((line, index) => (
              <span key={index}>
                {index > 0 ? "\n" : null}
                <span dangerouslySetInnerHTML={{ __html: line }} />
              </span>
            ))}</>}
      </code>
    </pre>
  );
}
