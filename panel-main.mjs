// No CLI, TypeScript renderer or SQLite on the pane's startup path.
import { showPanel } from './panel.mjs';
showPanel(...process.argv.slice(2));
