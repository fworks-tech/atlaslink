"use client";

import { IconBrandGithub } from "@tabler/icons-react";

const LINK = "text-muted transition-colors hover:text-foreground";

export default function Footer({ className = "" }: { className?: string }) {
  return (
    <footer className={`mx-auto w-full max-w-7xl border-t border-line px-4 py-6 sm:px-8 ${className}`}>
      <div className="flex flex-col items-start justify-between gap-3 text-xs text-muted sm:flex-row sm:items-center">
        <p>
          atlaslink · Ask Atlas. Together, live. · built on{" "}
          <a href="https://github.com/fworks-tech/agenthood" target="_blank" rel="noopener noreferrer" className="underline decoration-line underline-offset-2 hover:text-foreground">
            Agenthood
          </a>{" "}
          · by{" "}
          <a href="https://flabs.tech" target="_blank" rel="noopener noreferrer" className="underline decoration-line underline-offset-2 hover:text-foreground">
            Fabio Ritzel Borges
          </a>
        </p>
        <nav aria-label="Footer" className="flex items-center gap-4">
          <a href="https://github.com/fworks-tech/atlaslink/blob/main/README.md" target="_blank" rel="noopener noreferrer" className={LINK}>
            Docs
          </a>
          <a href="https://github.com/fworks-tech/atlaslink" target="_blank" rel="noopener noreferrer" className={`${LINK} inline-flex items-center gap-1.5`}>
            <IconBrandGithub size={14} />
            GitHub
          </a>
        </nav>
      </div>
    </footer>
  );
}
