import { getLatestPrompt } from '../api/util.ts';
import { llmToolcall, CONTEXTS, getTypeFromFile, useTypeFromFile } from '../llm.ts';
import { getLogger } from '../logger/logger.ts';
import {
	type _Status,
	TaskType,
	Status,
	type StateTransaction,
} from '../state/types.ts';
import { getExec, setExec } from '../state/util.ts';
import { toolRegistry } from '../tools/ToolRegistry.ts';
import { toolExec, appendToTransactionLog } from './util.ts';
import { randomUUID } from 'node:crypto';

const logger = getLogger('ExecutionWorker');

export const getToolExecPayload = async (
	task: string,
	currObj: StateTransaction
) =>
	await llmToolcall(`
You are an System Execution agent.

Your job is to take decomposed tasks written into concise executable steps and execute them using internal APIs identified in the ToolSchemas.

ToolSchemas:
${toolRegistry.listSchemas()}
${CONTEXTS['fileSystemSchema']}

Tool Request Format Types:
${await getTypeFromFile({file: 'ApiToolChain.d.ts'})}

Task:
${task}

Current Transaction Status:
${JSON.stringify(currObj.status)}

Current Transaction Related Tasks:
${JSON.stringify(currObj.related)}

Current Transaction Full promptChain:
${JSON.stringify(currObj.promptChain)}

RULES:
- Use ONLY valid JSON as output 
- Always explain reasoning
- Do NOT include markdown
- There are at most 5 steps
- Steps are concrete and actionable
- Any text not in Javascript notation MUST be prepended with a comment

ONLY ACCEPTABLE OUTPUT FORMAT:
${useTypeFromFile({file: 'ApiToolChain.d.ts', typeName: 'ToolCallPayload'})}
`);

export const runExec = async (exec_id: string, verbose?: boolean) => {
	
	if (verbose) logger.debug(`RunExec, id: ${exec_id}`);
	
	// set status
	await setExec({
		id: exec_id,
		status: { 
			status: Status.RUNNING 
		},
	});

	const currEntry: StateTransaction = await getExec(exec_id);

	// currently latest appended
	const userRequest = await getLatestPrompt({id: exec_id, promptType: 'userRequestChain'});
	
	let output: string | undefined;

	try {

		let toolExecChain = await getToolExecPayload(userRequest, currEntry);

		await appendToTransactionLog({
			_id: exec_id,
			type: TaskType.EXECUTION,
			newUserRequest: userRequest,
		});

		// task execution env
		const toolExecId = randomUUID();
		const toolOutput = await toolExec({
			toolExecId,
			task: userRequest,
			toolExecPayload: toolExecChain,
		});

		// execution result
		if (typeof toolOutput === 'string') {
			output = toolOutput;

			await setExec({
				id: exec_id,
				status: { status: Status.COMPLETED },
				result: output,
			});

			await appendToTransactionLog({
				_id: exec_id,
				type: TaskType.EXECUTION,
				newLLMResponse: output,
			});
		}

		// we shouldn't hit this, just safety
		else
			throw new Error(
				`toolOutput did not match expected string output type: ${typeof toolOutput}, ${JSON.stringify(toolOutput)}`,
			);

	} catch (e) {
		logger.error(`something went wrong in RunExec: ${e}`);

		await setExec({
			id: exec_id,
			status: { status: Status.FAILED },
			result: `${JSON.stringify(e)}`,
		});
	}

	return output;
};
