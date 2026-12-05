import { defineConfig } from 'retouche-dev/config'

/**
 * Retouche marks every element whose call site overrides the design system's type styles, and every nested corner that
 * doesn't fit its container. It runs only in `bun run dev`: never in a build, in CI or in production, and with voice
 * sessions off (they send page screenshots and speech to a model provider).
 *
 * These are the console's own components that set their own text, or render one that does (Retouche trusts what a
 * listed component renders). Layout-only components (Panel, Region, ActionBar, AppShell, Link, Icon) set no type.
 * Names are the function names React sees.
 */
export default defineConfig({
  components: [
    // shadcn/ui, restyled
    'Button',
    'Badge',
    'CountBadge',
    'Kbd',
    'Label',
    'Input',
    'Textarea',
    'NativeSelect',
    'InputGroup',
    'Field',
    'ToggleGroup',
    'ToggleGroupItem',
    'TabsTrigger',
    'TableHead',
    'TableCell',
    'DialogTitle',
    'DialogDescription',
    'DialogTarget',
    'DialogBody',
    'AlertDialogTitle',
    'AlertDialogDescription',
    'SheetTitle',
    'SheetDescription',
    'DropdownMenuItem',
    'DropdownMenuCheckboxItem',
    'DropdownMenuRadioItem',
    'DropdownMenuLabel',
    'Alert',
    'Empty',
    // Our own
    'PanelHeader',
    'PageHeader',
    'StateBadge',
    'ItemState',
    'Tile',
    'Num',
    'Mono',
    'Initials',
    'CommandChip',
    'ThemeChoice',
    'BarList',
  ],
})
