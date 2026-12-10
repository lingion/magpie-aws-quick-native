// Realistic client tool catalog, part 1: Claude Code core tools.
// Names, descriptions and parameter shapes follow the real client tools so a
// model can tell what each one does. Used only by the isolated probes.
const S = (properties, required = []) => ({ type: 'object', properties, required })

export const CORE_TOOLS = [
  {
    name: 'Agent',
    description: 'Launch a new agent to handle complex, multi-step tasks. Use for independent work that can run in parallel, or when answering means reading across several files. The agent returns only its final report.',
    schema: S({
      description: { type: 'string', description: 'A short (3-5 word) description of the task.' },
      prompt: { type: 'string', description: 'The task for the agent to perform.' },
      subagent_type: { type: 'string', description: 'The type of specialized agent to use for this task.' },
      model: { type: 'string', enum: ['sonnet', 'opus', 'haiku', 'fable'], description: 'Optional model override for this agent.' },
      effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Optional reasoning effort level.' },
      isolation: { type: 'string', enum: ['worktree', 'remote'], description: 'Isolation mode: worktree creates a temporary git worktree.' },
    }, ['description', 'prompt']),
  },
  {
    name: 'AskUserQuestion',
    description: 'Ask the user one to four questions when a decision is genuinely theirs to make and cannot be resolved from the request, the code, or sensible defaults. Each question has two to four options.',
    schema: S({
      questions: { type: 'array', description: 'Questions to ask the user (1-4 questions).', items: { type: 'object', properties: { question: { type: 'string' }, header: { type: 'string' }, options: { type: 'array', items: { type: 'object' } }, multiSelect: { type: 'boolean' } }, required: ['question', 'header', 'options', 'multiSelect'] } },
    }, ['questions']),
  },
  {
    name: 'Bash',
    description: 'Executes a given bash command and returns its output. Use for running shell commands such as git, npm, python, ls, cat, find and grep when dedicated tools do not fit. Working directory persists between calls; shell state such as environment variables does not.',
    schema: S({
      command: { type: 'string', description: 'The command to execute.' },
      description: { type: 'string', description: 'Clear, concise description of what this command does in active voice.' },
      timeout: { type: 'number', description: 'Optional timeout in milliseconds (max 600000).' },
      run_in_background: { type: 'boolean', description: 'Run the command detached in the background.' },
      dangerouslyDisableSandbox: { type: 'boolean', description: 'Override sandbox mode and run without sandboxing.' },
    }, ['command']),
  },
  {
    name: 'CronCreate',
    description: 'Schedule a prompt to be enqueued at a future time, either once or on a recurring cron schedule. Use only when the user explicitly asks for a scheduled task or recurring job.',
    schema: S({
      cron: { type: 'string', description: 'Standard 5-field cron expression in local time, or a one-shot form such as "30 14 28 2 *".' },
      prompt: { type: 'string', description: 'The prompt to enqueue at each fire time.' },
      recurring: { type: 'boolean', description: 'true for a repeating schedule, false for a one-shot task.' },
      durable: { type: 'boolean', description: 'true to persist the task to .claude/scheduled_tasks.json.' },
    }, ['cron', 'prompt']),
  },
  {
    name: 'CronDelete',
    description: 'Cancel a scheduled task by its id.',
    schema: S({ id: { type: 'string', description: 'Job ID returned by CronCreate.' } }, ['id']),
  },
  {
    name: 'CronList',
    description: 'List all scheduled tasks with their ids, schedules and prompts.',
    schema: S({}),
  },
  {
    name: 'Edit',
    description: 'Performs exact string replacement in a file. You must Read the file in this conversation before editing. The old_string must match exactly and be unique unless replace_all is true.',
    schema: S({
      file_path: { type: 'string', description: 'The absolute path to the file to modify.' },
      old_string: { type: 'string', description: 'The text to replace.' },
      new_string: { type: 'string', description: 'The text to replace it with (must be different from old_string).' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence instead of just one.' },
    }, ['file_path', 'old_string', 'new_string']),
  },
  {
    name: 'EnterPlanMode',
    description: 'Use this tool proactively when starting a non-trivial implementation task to plan the approach before writing code. Enters plan mode, where edits are not permitted until ExitPlanMode is approved.',
    schema: S({}),
  },
  {
    name: 'EnterWorktree',
    description: 'Create an isolated git worktree and switch the session into it. Only use when the user or project instructions explicitly ask for worktree isolation.',
    schema: S({
      name: { type: 'string', description: 'Name for a new worktree branch.' },
      path: { type: 'string', description: 'Path to an existing worktree to enter instead of creating one.' },
    }),
  },
  {
    name: 'ExitPlanMode',
    description: 'Exit plan mode and present the plan to the user for approval. Only call this after you have written the complete plan.',
    schema: S({}),
  },
  {
    name: 'ExitWorktree',
    description: 'Exit a worktree session and return to the original directory. Handles removal or keeping the worktree based on the action.',
    schema: S({
      action: { type: 'string', enum: ['keep', 'remove'], description: 'What to do with the worktree.' },
      discard_changes: { type: 'boolean', description: 'Required when removing a worktree with uncommitted changes.' },
    }, ['action']),
  },
  {
    name: 'Glob',
    description: 'Fast file pattern matching that works with any codebase size. Supports glob patterns such as "**/*.js" or "src/**/*.ts". Returns matching file paths sorted by modification time. Use it to find files by name.',
    schema: S({
      pattern: { type: 'string', description: 'The glob pattern to match files against.' },
      path: { type: 'string', description: 'The directory to search in. Defaults to the current working directory.' },
    }, ['pattern']),
  },
  {
    name: 'Grep',
    description: 'A powerful search tool built on ripgrep. Searches file contents with regular expressions, supports filtering by glob or file type, and returns matching lines, files with matches, or counts.',
    schema: S({
      pattern: { type: 'string', description: 'The regular expression pattern to search for in file contents.' },
      path: { type: 'string', description: 'File or directory to search in. Defaults to the current working directory.' },
      glob: { type: 'string', description: 'Glob pattern to filter files, e.g. "*.js".' },
      output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'], description: 'Output mode: content shows matching lines, files_with_matches shows file paths, count shows match counts.' },
      '-i': { type: 'boolean', description: 'Case insensitive search.' },
      '-n': { type: 'boolean', description: 'Show line numbers in output.' },
      '-A': { type: 'number', description: 'Number of lines to show after each match.' },
      '-B': { type: 'number', description: 'Number of lines to show before each match.' },
      '-C': { type: 'number', description: 'Number of lines to show before and after each match.' },
      type: { type: 'string', description: 'File type to search, e.g. js, py, rust.' },
      head_limit: { type: 'number', description: 'Limit output to the first N lines or entries.' },
      offset: { type: 'number', description: 'Skip the first N lines or entries before applying head_limit.' },
      multiline: { type: 'boolean', description: 'Enable multiline mode where patterns may span lines.' },
    }, ['pattern']),
  },
  {
    name: 'ListAgents',
    description: 'Lists agents you can send messages to: in-process subagents, teammates, other local sessions, and cloud sessions.',
    schema: S({}),
  },
  {
    name: 'Monitor',
    description: 'Start a background monitor that streams events from a long-running script. Each stdout line is an event. Use for one notification per occurrence, until a known end. For a single notification use Bash with run_in_background instead.',
    schema: S({
      command: { type: 'string', description: 'Shell command or script. Each stdout line is an event; exit ends the watch.' },
      description: { type: 'string', description: 'Short human-readable description of what is being monitored.' },
      timeout_ms: { type: 'number', description: 'Kill the monitor after this deadline in milliseconds.' },
      ws: { type: 'object', description: 'WebSocket source: open a WebSocket and stream each incoming text frame as an event.' },
    }, ['description', 'timeout_ms']),
  },
  {
    name: 'NotebookEdit',
    description: 'Replaces, inserts or deletes a single cell in a Jupyter notebook (.ipynb). The notebook_path must be absolute.',
    schema: S({
      notebook_path: { type: 'string', description: 'The absolute path to the Jupyter notebook file to edit.' },
      cell_id: { type: 'string', description: 'The ID of the cell to edit.' },
      new_source: { type: 'string', description: 'The new source for the cell.' },
      cell_type: { type: 'string', enum: ['code', 'markdown'], description: 'The type of the cell.' },
      edit_mode: { type: 'string', enum: ['replace', 'insert', 'delete'], description: 'The type of edit to make.' },
    }, ['notebook_path', 'new_source']),
  },
  {
    name: 'Read',
    description: 'Reads a file from the local filesystem. You can access any file directly by its absolute path. Reads up to 2000 lines by default. Supports text files, images, PDFs and Jupyter notebooks.',
    schema: S({
      file_path: { type: 'string', description: 'The absolute path to the file to read.' },
      offset: { type: 'integer', description: 'The line number to start reading from.' },
      limit: { type: 'integer', description: 'The number of lines to read.' },
      pages: { type: 'string', description: 'Page range for PDF files, e.g. "1-5".' },
      allow_large: { type: 'boolean', description: 'Set to true to read a text file that exceeds the usual size limits.' },
    }, ['file_path']),
  },
  {
    name: 'ReportFindings',
    description: 'Report code-review findings as a typed list so the host UI can render them. Use only when the active code-review instructions tell you to report findings with this tool.',
    schema: S({
      level: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Effort level the review ran at.' },
      findings: { type: 'array', description: 'Verified findings, most-severe first.', items: { type: 'object' } },
    }, ['findings']),
  },
  {
    name: 'ScheduleWakeup',
    description: 'Schedule when to resume work in dynamic loop mode, when the user invoked /loop without an interval and asked you to self-pace iterations. Not for polling background work.',
    schema: S({
      delaySeconds: { type: 'number', description: 'Seconds from now to wake up. Clamped to [60, 3600].' },
      reason: { type: 'string', description: 'One short sentence explaining the chosen delay.' },
      prompt: { type: 'string', description: 'The /loop input to fire on wake-up.' },
      stop: { type: 'boolean', description: 'End the loop immediately; when true all other fields are ignored.' },
      noop: { type: 'boolean', description: 'true if nothing changed and there is nothing to report.' },
    }),
  },
  {
    name: 'SendMessage',
    description: 'Send a message to another agent or session by its id or name, or continue a previously spawned agent with its context intact.',
    schema: S({
      to: { type: 'string', description: 'The agent id or name to send to.' },
      message: { type: 'string', description: 'The message content to send.' },
    }, ['to', 'message']),
  },
  {
    name: 'SendUserFile',
    description: 'Send files to the user, such as a generated diagram, report, screenshot or built artifact, so they are surfaced rather than only mentioned.',
    schema: S({
      files: { type: 'array', description: 'File paths to send. Always pass an array, even for a single file.', items: { type: 'string' } },
      caption: { type: 'string', description: 'Optional short caption with context.' },
      status: { type: 'string', enum: ['normal', 'proactive'], description: 'proactive when initiating, normal when replying.' },
      display: { type: 'string', enum: ['render', 'attach'], description: 'How the file is presented.' },
    }, ['files', 'status']),
  },
  {
    name: 'Skill',
    description: 'Invoke a skill: a packaged set of instructions the user or project has set up for a particular kind of task. Call it when the task at hand is one a listed skill covers, or when the user asks for a skill by name.',
    schema: S({
      skill: { type: 'string', description: 'The name of the skill to invoke.' },
      args: { type: 'string', description: 'Optional arguments to pass through.' },
    }, ['skill']),
  },
  {
    name: 'TaskStop',
    description: 'Stops a running background task by its ID, such as a background shell or a subagent.',
    schema: S({
      task_id: { type: 'string', description: 'The ID of the background task to stop.' },
      shell_id: { type: 'string', description: 'Deprecated: use task_id instead.' },
    }, ['task_id']),
  },
  {
    name: 'ToolSearch',
    description: 'Fetches full schema definitions for deferred tools so they can be called. Deferred tools appear by name but their schemas are not loaded until fetched with a select query or keyword search.',
    schema: S({
      query: { type: 'string', description: 'Query to find deferred tools: "select:<name>" for direct selection, or keywords to search.' },
      max_results: { type: 'number', description: 'Maximum number of results to return (default 5).' },
    }, ['query']),
  },
  {
    name: 'Workflow',
    description: 'Execute a workflow script that orchestrates multiple subagents deterministically. Only call this tool when the user has explicitly opted into multi-agent orchestration.',
    schema: S({
      script: { type: 'string', description: 'Self-contained workflow script. Must begin with an exported meta literal.' },
      name: { type: 'string', description: 'Name of a predefined or saved workflow.' },
      description: { type: 'string', description: 'Ignored: set the description in the script meta block.' },
      args: { type: 'string', description: 'Optional input value exposed to the script as the global args, verbatim.' },
      scriptPath: { type: 'string', description: 'Path to a workflow script file on disk to iterate on a prior run.' },
      resumeFromRunId: { type: 'string', description: 'Run ID of a prior Workflow invocation to resume.' },
    }),
  },
  {
    name: 'Write',
    description: 'Writes a file to the local filesystem, overwriting if one exists. Use for creating a new file, or fully replacing one you have already read. Prefer Edit for partial changes.',
    schema: S({
      file_path: { type: 'string', description: 'The absolute path to the file to write (must be absolute).' },
      content: { type: 'string', description: 'The content to write to the file.' },
    }, ['file_path', 'content']),
  },
]
