import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * DSH moves package sources between releases (0.2.3 put ui-primitives and ui-dockkit
 * under `src/client/`). Return the first candidate that exists in the checked-out Host,
 * relative to it, so a fixture keeps working on both layouts.
 */
export function hostSource(hostDir, ...candidates) {
  const found = candidates.find((path) => existsSync(resolve(hostDir, path)))
  if (!found) throw new Error(`None of these Host sources exist in ${hostDir}: ${candidates.join(', ')}`)
  return found
}

const PRIMITIVE_ATOMS = ['Button.tsx', 'Input.tsx', 'Modal.tsx', 'StateDot.tsx', 'Switch.tsx', 'Tag.tsx',
  'TerminalBlock.tsx', 'Toast.tsx', 'useAnchoredPosition.ts', 'useDismissOnOutsidePointer.ts',
  'useModalLayer.ts', 'ConnectionIndicator.tsx', 'Tooltip.tsx', 'FishLogo.tsx',
  // DSH 0.2.1's plugin manager also renders tab strips and menus.
  'Menu.tsx', 'SegmentedTabs.tsx', 'input-modality.ts', 'icons/index.tsx', 'plugin-artwork.tsx',
  // DSH 0.2.3's plugin manager adds version checkboxes and bundle detail documents.
  'Checkbox.tsx', 'DetailDocument.tsx']

/**
 * An esbuild onLoad replacement for the ui-primitives barrel that re-exports only the atoms
 * Host pages render, keeping unrelated barrel side effects (Markdown, code viewers) out.
 * Matches both `src/index.ts` (≤ 0.2.2) and `src/client/index.ts` (0.2.3+).
 */
export function primitiveAtoms(hostDir) {
  const dir = resolve(hostDir, hostSource(hostDir, 'packages/client/ui-primitives/src/client/Button.tsx',
    'packages/client/ui-primitives/src/Button.tsx'), '..')
  return {
    dir,
    filter: /ui-primitives\/src\/(client\/)?index\.ts$/,
    load: () => ({
      contents: PRIMITIVE_ATOMS.filter((file) => existsSync(resolve(dir, file)))
        .map((file) => `export * from './${file}'`).join('\n'),
      resolveDir: dir, loader: 'ts',
    }),
  }
}

/** Whether the checked-out Host still ships a source file. */
export const hostHas = (hostDir, path) => existsSync(resolve(hostDir, path))
