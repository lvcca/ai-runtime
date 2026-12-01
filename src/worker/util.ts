import {
	llmDataNarrower,
	llmAnalyzeShellBranch,
	llmShellBranAnalystSimplifier,
	llmTaskSummarizer,
	getTypeFromFile,
	CONTEXTS,
	useTypeFromFile,
} from '../llm.ts';
import { getLogger } from '../logger/logger.ts';
import type {
	Parameter,
	Tool,
	ToolCallPayload,
} from '../prompts/types/ApiToolChain.js';
import type { StandardStreams } from '../prompts/types/ShellExecutor.js';
import type { SummaryType } from '../prompts/types/SummaryType.js';
import { redisGet } from '../state/state.ts';
import {
	type PromptChain,
	type RelatedTransactionsChain,
	type _Status,
	TaskType,
	type StateTransaction,
	Status,
} from '../state/types.ts';
import {
	getExec,
	getJob,
	getShellJob,
	getTask,
	setExec,
	setJob,
	setShellJob,
	setTask,
} from '../state/util.ts';
import {
	type _func,
	type RegisteredToolEntry,
	toolRegistry,
} from '../tools/ToolRegistry.ts';
import crypto from 'node:crypto';

const logger = getLogger('worker_util');

export const parseJsonSafe = <T>(text: string): T => {
	logger.debug(`parseJsonSafe text: ${text}`);

	try {
		return JSON.parse(text) as T;
	} catch (e) {
		throw new Error(`invalid json: ${text}, error: ${getError(e)}`);
	}
};


/**
 * 
 * @param text 
 * @returns first valid LLM_RESPONSE found
 */

export const extractResponseBlock = async (text: string) => {
	const pattern = /<LLM_RESPONSE>([\s\S]*?)<\/LLM_RESPONSE>/;

	const match = text.match(pattern);

	logger.info(`extract response block text: ${text}, match: ${match}`);

	if (match) return match[1].trim();

	else {
		let validJson = false;

		// try to parseAsJson
		try {
			parseJsonSafe(text);
			validJson = true;
		} catch (e) {
			logger.error(`extracted text was not valid json, ${e}`);
		}

		// actual error exit
		if (!validJson) {
			logger.debug(`no match found defaulting to text passed in: ${text}`);
			return text;
		} else
			throw new Error(
				`unexpected error in extractResponseBlock: validJson: ${validJson}, text: ${text}`,
			);
	}
};

export const updateRelated = async ({
	_id,
	type,
	related,
}: {
	_id: string;
	type: TaskType;
	related: RelatedTransactionsChain;
}) => {
	let success = false;

	try {
		// get current state
		let _tx: StateTransaction | undefined = await getStateCommon({_id, type})

		if (!_tx) throw new Error(`could not find entry... ${_id}`);

		// update current state
		const newJobs = related?.toolJob;
		if (newJobs)
			for (let i = 0; i < newJobs?.length; i++)
				if (!_tx.related?.toolJob?.includes(newJobs[i]))
					_tx.related?.toolJob?.push(newJobs[i]);

		const newExecs = related?.exec;
		if (newExecs)
			for (let i = 0; i < newExecs?.length; i++)
				if (!_tx.related?.exec?.includes(newExecs[i]))
					_tx.related?.exec?.push(newExecs[i]);

		const newTask = related?.task;
		if (newTask)
			for (let i = 0; i < newTask?.length; i++)
				if (!_tx.related?.task?.includes(newTask[i]))
					_tx.related?.task?.push(newTask[i]);

		success = await setStateCommon({_tx, type})

	} catch (e) {
		logger.error(`something went wrong in updateRelated ${e}`);
	}

	return success;
};

export const appendToTransactionLog = async ({
	_id,
	type,
	newUserRequest,
	newLLMResponse,
}: {
	_id: string;
	type: TaskType;
	//
	newUserRequest?: string;
	newLLMResponse?: string;
	//
}) => {
	let success = false;
	try {
		let currTx: StateTransaction | undefined = await getStateCommon({_id, type})
		assert(!!currTx, `no tx found!`)
		
		const newUserReqChain = structuredClone([
			...(currTx?.promptChain?.userRequestChain ?? []),
		]);
		const newLLMResponseChain = structuredClone([
			...(currTx?.promptChain?.llmResponseChain ?? []),
		]);

		if (newUserRequest && !newUserReqChain.includes(newUserRequest))
			newUserReqChain.push(newUserRequest);
		if (newLLMResponse && !newLLMResponseChain.includes(newLLMResponse))
			newLLMResponseChain.push(newLLMResponse);
		
		const newPromptChain: PromptChain = {
			userRequestChain: newUserReqChain,
			llmResponseChain: newLLMResponseChain,
		};

		const _tx: StateTransaction = {
			id: _id,
			status: currTx?.status,
			promptChain: newPromptChain,
			type: currTx?.type,
		};

		// persist 
		success = await setStateCommon({_tx, type})
		logger.debug(`persisted: ${success}`)

	} catch (e) {
		logger.error(
			`something went wrong in appendToTransactionLog: ${getError(e)}`,
		);
	}

	return success;
};

export const getStateCommon = async (
	{_id, type} : 
	{_id: string, type: TaskType}
	) => {
	let _tx: StateTransaction | undefined;

	switch (type) {
		case TaskType.SHELL_JOB:
			_tx = await getShellJob(_id);
			break;
		case TaskType.TOOL_JOB:
			_tx = await getJob(_id);
			break;
		case TaskType.TASK_DIRECT:
		case TaskType.TASK:
			_tx = await getTask(_id);
			break;
		case TaskType.EXECUTION:
			_tx = await getExec(_id);
			break;
		default:
			logger.warn(`no case for type: ${type}`);
			break;
	}
	return _tx;
}

export const setStateCommon = async (
	{_tx, type} : 
	{_tx: StateTransaction, type: TaskType}
	) => {

	let success = false
	
	switch (type) {
		case TaskType.SHELL_JOB:
			success = await setShellJob(_tx);
			break;
		case TaskType.TOOL_JOB:
			success = await setJob(_tx);
			break;
		case TaskType.TASK_DIRECT:
		case TaskType.TASK:
			success = await setTask(_tx);
			break;
		case TaskType.EXECUTION:
			success = await setExec(_tx);
			break;
		default:
			logger.warn(`no case for type: ${type}`);
			break;
	}

	return success;

}

export const execWrapper = async (func: _func, args: string[]) => {
	let result: string | undefined;

	try {
		result = await func(...args);
		if (result === undefined) {
			result = `${func.name} call returned undefined, assume successful execution`;
		}
	} catch (e) {
		logger.error(`something went wrong in execWrapper: ${getError(e)}`);
	}

	return result;
};


/**
 *
 * @param key : job id
 * @param tool : tool entry object
 * @param Params : tool params
 * @returns
 */

const safeExecute = async (
	key: string,
	tool: RegisteredToolEntry,
	Params: Parameter[],
	verbose?: boolean,
) => {
	if (!tool.func)
		throw new Error(
			`something went wrong in SafeExecute, tool: ${JSON.stringify(tool)} `,
		);

	let safeResult: string = String();
	let tmpExecResult: unknown = safeResult;

	await setJob({
		id: key,
		status: { 
			status: Status.RUNNING, 
			message: 'In safe Execute' 
		},
	});

	try {
		const func = tool.func;
		const params = Params.map((p) => p.value);

		if (verbose) logger.info(`func: ${func.name}, params: ${JSON.stringify(params)}`);

		tmpExecResult = await execWrapper(func, params);

		if (verbose) logger.info(`func results: ${JSON.stringify(tmpExecResult)}`);

		switch (true) {
			case tmpExecResult === undefined:
			case tmpExecResult === null:
				throw new Error(`no result returned from func call in SafeExecute`);

			case typeof tmpExecResult === 'string':
				safeResult = tmpExecResult;
				break;

			case typeof tmpExecResult === 'object': {
				const _result: StandardStreams = tmpExecResult as StandardStreams;

				if (!_result.input) break;

				logger.info('is a shell result type');

				// get arrays
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const keys = Object.keys(tmpExecResult as any);
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const vals = Object.values(tmpExecResult as any);

				// find keys
				const output = keys.findIndex((k) => k === 'output');
				const error = keys.findIndex((k) => k === 'error');
				const input = keys.findIndex((k) => k === 'input');

				if (output > -1 || error > -1 || input > -1) {
					// map to vals
					const _input = `${vals[input]}` as string;
					const _output = `${vals[output]}` as string;
					const _error = `${vals[error]}` as string;

					safeResult =
						_output ||
						_error ||
						_input ||
						'[*] no response from shell, assume exited successfully'; // placeholder failsafe

					logger.warn(`validResult: ${safeResult}`);
				}
				break;
			}

			default:
				safeResult = `${tmpExecResult}`;
				logger.warn(
					`no case found for result ${JSON.stringify(tmpExecResult)}, result type: ${typeof tmpExecResult}`,
				);
		}

		await setJob({
			id: key,
			status: {
				status: Status.COMPLETED,
				message: 'Execution complete!',
			},
		});

		logger.info(
			`[*] SafeExecute result: ${JSON.stringify(tmpExecResult)}, validResult: ${safeResult}`,
		);

		return safeResult;
	} catch (e) {
		const msg = `something went wrong in SafeExecute: ${JSON.stringify(getError(e))}, tool: ${JSON.stringify(tool)}, Params: ${JSON.stringify(Params)}`;

		await setJob({
			id: key,
			status: { status: Status.FAILED, message: msg },
		});

		logger.error(msg);
	}

	return safeResult;
};

export const getError = (e: unknown) => {
	const error =
		e instanceof Error ? `${e.name}: ${e.message}\n${e.stack}` : String(e);
	return error;
};

const AddJob = async ({id, job_id, type}:{id: string, job_id: string, type: TaskType}) => {
	let saved = false;
	let entry: StateTransaction | undefined;

	switch(type) {
		case TaskType.EXECUTION:
			entry = await getExec(id);
			break;

		default:
			logger.warn(`no case for AddJob type: ${type}`)
	}

	assert(entry !== undefined, 'fix me')

	const related = entry?.related;
	const jobs = related?.toolJob ?? [];

	// save job id in parent
	jobs?.push(job_id);

	switch (entry?.type) {
		case TaskType.EXECUTION:
			saved = await setExec({
				...entry,
				related: { ...related, toolJob: jobs },
			});
			break;

		default:
			logger.warn(`no case found for ${entry?.type} in addJobToTask..`);
	}

	assert(saved, 'AddJob save failed!')

	return saved;
};

export const formatJobResults = (jobs: Map<string, string | undefined>): string => {
	if (jobs.size === 0) {
		return 'FAILED\nNo jobs were executed.';
	}

	const results: string[] = [];

	for (const [job, response] of jobs.entries()) {
		results.push(
			`### ${job}\n${response?.trim() || 'FAILED: No response was returned.'}`
		);
	}

	return [
		'# START JOB EXECUTION RESULTS',
		'The following is a summary of all executed jobs and their responses.',
		'',
		...results,
		'',
		'# END OF JOB RESULTS',
	].join('\n');
};

/**
 * @param exec_id transaction id
 * @param {ToolCallPayload} toolPayload llm generated tool payload in json form
 * @throws {Error} on pivot | branching, prevent further execution
 * @returns
 */

const execToolCall = async (exec_id: string, toolPayload: ToolCallPayload, verbose?: boolean) => {
	let pivotRequired = false;
	let final_results: string = 'FAILED';
	let jobs = new Map<string, string | undefined>(); // local map of jobs within function call
	
	try {

		const toolExecutionSteps = toolPayload.identifiedInternalToolsRequired; // in order of execution llm decided

		for (const step of toolExecutionSteps) {

			// make new transaction for each step
			const jobId = crypto.randomUUID();

			try {
				// prevent unnessary executions if pivot identified

				if (pivotRequired) throw new Error('pivotRequired in branching!');

				// track locally
				jobs.set(jobId, undefined);

				// track app state
				await setJob({
					id: jobId,
					type: TaskType.TOOL_JOB,
					status: { status: Status.QUEUED },
					related: { exec: [exec_id] },
					job: JSON.stringify(step),
				});

				// add link to main task
				await AddJob({
					id: exec_id, 
					job_id: jobId, 
					type: TaskType.EXECUTION
				});

				// always be type safe with llm generated stuffs
				let safeToolName: unknown = step['Tool'];

				// try parse as tool first
				if (typeof safeToolName !== 'string') {
					let _tool = safeToolName as Tool;

					let SafeToolObject: Tool = {
						name: _tool['name'] ?? '',
						description: _tool['description'] ?? '',
						parameters: _tool['parameters'] ?? [],
						return: _tool['return'],
					};

					safeToolName = SafeToolObject.name;
				}

				const params = step.Params ?? [];

				if (verbose) logger.info(
					`identified tool: ${JSON.stringify(safeToolName)}, params: ${JSON.stringify(params)}`,
				);

				const foundToolEntry: RegisteredToolEntry | undefined =
					toolRegistry.getRegisteredToolEntry(safeToolName as string);

				if (!foundToolEntry)
					throw new Error(
						`could not find tool ${JSON.stringify(safeToolName)}`,
					);

				const result = await safeExecute(jobId, foundToolEntry, params);
				if (!result) logger.warn('no result came back from safeExecute');
				jobs.set(jobId, result); // set result locally
				
				// set result app state
				await setJob({
					id: jobId,
					type: TaskType.TOOL_JOB,
					status: { status: Status.COMPLETED },
					job: JSON.stringify(step),
					result,
				});

			} catch (e) {
				logger.error(
					`something went wrong in TaskProcessJob step: ${JSON.stringify(getError(e))}`,
				);

				await setJob({
					id: jobId,
					type: TaskType.TOOL_JOB,
					status: { 
						status: Status.FAILED 
					},
					related: { 
						exec: [exec_id] 
					},
					job: JSON.stringify(step),
					result: `${JSON.stringify(getError(e))}`,
				});
				continue;
			}
		}

		final_results = formatJobResults(jobs);
		
	} catch (e) {
		logger.error(
			`something went wrong in TaskProcessJob: ${JSON.stringify(getError(e))}`,
		);
	}

	if (verbose) logger.info(`final results from process task util: ${final_results}`);

	return final_results;
};

/**
	 * # order 
	 *   * narrow
	 * 	 * extract json
	 * 	 * parse json
	 * 	 * exec json
	 * 	 * return result
 * @param toolExecId id for tool exec transaction
 * @param task task attempting to be accomplished
 * @param toolExecPayload stringified tool exec payload
 * @returns {Promise<string>}
 */

export const toolExec = async ({
	toolExecId,
	task,
	toolExecPayload,
	verbose=true
}: {
	toolExecId: string;
	task: string;
	toolExecPayload: string;
	verbose?: boolean
}): Promise<string> => {

	if (verbose) logger.debug(`calling tool exec`);

	await setExec({
		id: toolExecId,
		status: { 
			status: Status.RUNNING, 
			message: 'Tool Exec' 
		},
		type: TaskType.EXECUTION,
	});

	await appendToTransactionLog({
		_id: toolExecId,
		type: TaskType.EXECUTION,
		newUserRequest: task,
		newLLMResponse: toolExecPayload,
	});

	let execResult: string = 'FAILED';

	try {
		const narrowed = await llmDataNarrower(
			`sanitize the following output: \' ${toolExecPayload} \'`,
		);

		const responseBlock = await extractResponseBlock(narrowed);

		assert(responseBlock, 'no block found from narrowed response...')

		const jsonResponse = parseJsonSafe<ToolCallPayload>(responseBlock);
		const steps = jsonResponse.identifiedInternalToolsRequired;

		assert(Array.isArray(steps) && steps.length, 'no steps found...');

		// exec
		execResult = await execToolCall(toolExecId, jsonResponse);

		await setExec({
			id: toolExecId,
			result: execResult,
			status: { 
				status: Status.COMPLETED 
			},
		});

		await appendToTransactionLog({
			_id: toolExecId,
			type: TaskType.EXECUTION,
			newLLMResponse: execResult,
		});

	} catch (e) {
		logger.error(`something went wrong in toolExec: ${e}`);

		await setExec({
			id: toolExecId,
			status: { status: Status.FAILED, message: `${JSON.stringify(e)}` },
		});
	}

	// finalized formatted result from tool jobs run
	return execResult;
};

export const simplifyOpinion = async (next_step: string) =>
	await llmShellBranAnalystSimplifier(`
You are a quality assurance expert. 

Input:
${next_step}

Expected Output Format:
<LLM_RESPONSE>
${await useTypeFromFile({file: 'ShellBranch.d.ts', typeName: 'ShellBranchAnalysisSimplified'})}
</LLM_RESPONSE>
`);

const formatStringArray = (results: string[]) => {
	let res = ``;
	for (const result of results) {
		res += result + '\n';
	}
	return res;
};

export const getSecondOpinion = async (
	analysis: string,
	job_results: string[],
	job_ids: string[],
	task_id: string,
) =>
	await llmAnalyzeShellBranch(`
You are a quality assurance expert.

Your sole purpose is to evaluate the analysis of a job 

Analysis:
${analysis}

Pivot Decision Rule:
If pivot_required=true ALWAYS include a viable "next_step".                                        
Set pivot_required=true ONLY when the current execution trajectory can no longer realistically converge on successful task completion.
                                                   
A pivot is NOT required when:
- The branch is still progressing toward the task goal
- Failures are recoverable within the current execution strategy
- Additional execution within the same branch could still satisfy the task

A pivot IS recommended (pivot_recommended) when:
- original_task_goal has not been accomplished and next_step would change that.

Interpretation Rules:
- Evaluate trajectory viability from observed execution results and existing state.
- If original_task_goal not accomplished, lean towards pivot_required.

Do NOT:
- Expand beyond branch viability assessment

Each job must conform to the ShellResults structure:
${CONTEXTS['shellResultsTypes']}

Job Results:
${formatStringArray(job_results)}

Job IDs:
${formatStringArray(job_ids)}

Task Goal as original_task_goal:
${await getTask(task_id)}

Expected Output Format:
<LLM_RESPONSE>
${useTypeFromFile({file: 'ShellBranch.d.ts', typeName: 'ShellBranchAnalysis'})}
</LLM_RESPONSE>
`);

export const AnalyzeShellResults = async (
	job_results: string[],
	job_ids: string[],
	task_id: string,
) => {
	const finalResults = await llmAnalyzeShellBranch(`
You are a System Execution Branch Analysis agent.

Your sole responsibility is to evaluate whether the current execution branch remains viable for accomplishing the task goal.

IF pivot_required == falsey:
    You are NOT:
    - a planner
    - a shell command generator
    - a task executor
    - a strategy synthesizer

Do NOT propose commands, execution steps, remediation actions, or next-step plans.

Your only responsibility is branch viability analysis.

Pivot Decision Rule:
If pivot_required=true ALWAYS include a viable "next_step".                                        
Set pivot_required=true ONLY when the current execution trajectory can no longer realistically converge on successful task completion.
                                                   
A pivot is NOT required when:
- The branch is still progressing toward the task goal
- Failures are recoverable within the current execution strategy
- Additional execution within the same branch could still satisfy the task

A pivot IS required when:
- The branch has irreversibly diverged from the task goal
- Continuing execution within the current branch cannot satisfy the task
- The current execution strategy is no longer viable or helpful for resolving the current task.
- No viable continuation exists within the current branch.

Interpretation Rule:
Evaluate trajectory viability only from observed execution results.

Do NOT:
- infer or suggest future commands
- prescribe system actions
- construct next-step shell instructions
- expand beyond branch viability assessment

Each job must conform to the ShellResults structure:
${CONTEXTS['shellResultsTypes']}

Job Results:
${formatStringArray(job_results)}

Job IDs:
${formatStringArray(job_ids)}

Task Goal as original_task_goal:
${await getTask(task_id)}

Analysis Instructions:
1. Assess whether observed outputs remain aligned with the task goal
2. Determine whether successful completion is still reachable within this branch
3. Set pivot_required=true only if no viable continuation exists
4. Explain the reasoning strictly in terms of branch viability

Expected Output Format:
<LLM_RESPONSE>
	${useTypeFromFile({file: 'ShellBranch.d.ts', typeName: 'ShellBranchAnalysis'})}
</LLM_RESPONSE>`);

	return finalResults;
};

/**
 * summarize task
 * @param id
 * @returns
 */
export const summarizeExecTransaction = async (id: string) => {
	const currObj = await redisGet<StateTransaction>(id);
	const _obj = JSON.stringify(currObj);

	const summarizedTask = await llmTaskSummarizer(`
You are an ai task result summarizer.

Your job is to parse results and determine if a definitive next step is required.

Initial Tasks:
${currObj?.promptChain?.userRequestChain}

Task Results:
${currObj?.result}

Full Task Stringified Object:
${JSON.stringify(JSON.parse(_obj) as StateTransaction, null, 2)}

RULES:
- Return ONLY valid JSON
- Do not explain reasoning
- Do not include markdown
- Use at most 5 steps
- Steps must be concrete and actionable

OUTPUT FORMAT:
<LLM_RESPONSE>
SummaryType from {${await getTypeFromFile({file: 'SummaryType.d.ts'})}
}
</LLM_RESPONSE>
`);
	const summary = parseJsonSafe<SummaryType>( await extractResponseBlock(summarizedTask), );
	return summary;
};
