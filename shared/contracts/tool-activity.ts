import { CORE_TOOL_IDS, toolAllowed } from './tool-capability.ts';

/** Registered identifiers only; never display arbitrary worker labels or tool inputs. */
export function isActivityTool(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-z][a-z0-9_]{0,79}$/.test(value) &&
    toolAllowed(value, CORE_TOOL_IDS)
  );
}

const labels: Readonly<Record<string, string>> = {
  web_search: 'Searching the web',
  read_webpage: 'Reading a web page',
  read_document: 'Reading a document',
  create_document: 'Creating a document',
  list_files: 'Finding working files',
  read_file: 'Reading a working file',
  search_files: 'Searching files',
  write_file: 'Writing a file',
  patch_file: 'Editing a file',
  move_file: 'Moving a file',
  delete_file: 'Deleting a file',
  import_file: 'Importing a file',
  publish_file: 'Publishing a file',
  start_computer: 'Starting a computer',
  computer: 'Using the computer',
  install_skill: 'Installing a skill',
  run_skill: 'Running a skill',
  handoff: 'Handing work to another bot',
  list_skills: 'Checking skills',
  read_skill: 'Reading a skill',
  capture_screenshot: 'Saving a screenshot',
  list_artifacts: 'Finding files',
  read_artifact: 'Reading a file',
  save_artifact: 'Saving a file',
  list_connector_tools: 'Checking connected apps',
  call_connector_tool: 'Using a connected app',
  list_notes: 'Reading saved notes',
  save_note: 'Saving a note',
  update_note: 'Updating a note',
  delete_note: 'Deleting a note',
  create_bot: 'Creating a bot',
  get_bot: 'Checking bot settings',
  update_bot: 'Updating a bot',
  run_command: 'Running a command',
  read_command_output: 'Reading command output',
  coding_agent: 'Running a coding agent',
  request_secret: 'Opening secure key entry',
  list_secrets: 'Checking saved secret metadata',
  manage_secret: 'Managing a saved secret',
  create_reminder: 'Creating a reminder',
  list_reminders: 'Checking reminders',
  update_reminder: 'Updating a reminder',
  cancel_reminder: 'Cancelling a reminder',
  create_routine: 'Creating a routine',
  list_routines: 'Checking routines',
  update_routine: 'Updating a routine',
  pause_routine: 'Pausing a routine',
  resume_routine: 'Resuming a routine',
  delete_routine: 'Deleting a routine',
  find_company_bots: 'Finding company bots',
  request_bot_help: 'Preparing a request for another bot',
  check_bot_request: 'Checking a bot request',
  list_workspace_library: 'Browsing the workspace library',
  read_library_item: 'Reading a library item',
  publish_bot_template: 'Publishing a bot template',
  import_bot_template: 'Importing a bot template',
  publish_shared_skill: 'Publishing a shared skill',
  preview_shared_skill_update: 'Checking a shared skill update',
  sync_shared_skill: 'Updating a shared skill',
  set_library_published: 'Updating library visibility',
  list_connection_catalog: 'Finding available apps',
  request_connection: 'Preparing an app connection',
  create_webhook_trigger: 'Creating a webhook trigger',
};

export function toolActivityLabel(tool?: string): string {
  if (!isActivityTool(tool)) return 'Tool name unavailable';
  if (Object.hasOwn(labels, tool)) return labels[tool];
  const words = tool.replaceAll('_', ' ');
  return words[0].toUpperCase() + words.slice(1);
}
