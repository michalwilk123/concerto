"use client";

import { Slot } from "@radix-ui/react-slot";
import * as React from "react";
import type { EffectiveTheme } from "@/lib/theme";

const ThemeScopeContext = React.createContext<EffectiveTheme | undefined>(undefined);

export interface ThemeScopeProps extends React.HTMLAttributes<HTMLDivElement> {
  appearance: EffectiveTheme;
  asChild?: boolean;
}

export function ThemeScope({ appearance, asChild = false, children, ...props }: ThemeScopeProps) {
  const Scope = asChild ? Slot : "div";

  return (
    <ThemeScopeContext.Provider value={appearance}>
      <Scope {...props} data-theme-scope={appearance}>
        {children}
      </Scope>
    </ThemeScopeContext.Provider>
  );
}

export function useThemeScopeAppearance(): EffectiveTheme | undefined {
  return React.useContext(ThemeScopeContext);
}
