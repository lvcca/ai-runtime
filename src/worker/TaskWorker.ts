import { getLatestPrompt } from '../api/util.ts';
import { llmChat, llmTasks } from '../llm.ts';
import { getLogger } from '../logger/logger.ts';
import type { PlannerWorkerResultType } from '../prompts/types/PlannerWorkerTypes.js';
import { type _Status, Status, TaskType } from '../state/types.ts';
import { getTask, setTask } from '../state/util.ts';
import {
	getPlan,
	revisePlan,
} from './Planner.ts';
import { appendToTransactionLog } from './util.ts';

const logger = getLogger('TaskWorker');

const recursiveRevision = async ( 
	{task_id, revisionDepth, planningDepth, currTaskPrompt} : 
	{task_id: string, revisionDepth: number, currTaskPrompt: string, planningDepth: number}) => {

	const task = await getTask(task_id);

	assert(task !== undefined, 'task must exist');
	assert(task.status?.status === Status.RUNNING, 'task must be running to revise');
	assert(task.promptChain?.userRequestChain !== undefined, 'there must be at least 1 an entry in the promptChain from user')
	assert(task.promptChain?.llmResponseChain !== undefined, 'there must be at least 1 an entry in the promptChain from llm')

	// @TODO: is task originating from user request or from llm internal task?

	assert(task.promptChain.userRequestChain && task.promptChain.userRequestChain.length > 0, '')
	
	let revised_plan: string | undefined;
	let final_output: string | undefined;

	const plan = await getPlan({task: currTaskPrompt, maxSteps: planningDepth});

	assert(plan !== undefined, 'plan must exist to call inference')

	const latestTask = task.promptChain.userRequestChain[task.promptChain?.userRequestChain?.length - 1] // for now assume from user request

	for (let i = 0; i < revisionDepth; i++){
		
		const RevisePlanResult: PlannerWorkerResultType = await revisePlan({
				task_id,
				task: latestTask,
				plan,
			});

			revised_plan = RevisePlanResult.steps.join();

			final_output = await llmTasks(`
	You are a task execution agent.
	
	Your job is to complete the requested task using the provided plan.
	
	ORIGINAL TASK:
	${task}
	
	PLAN:
	${revised_plan}
	
	RULES:
	- Follow the steps carefully
	- Be concise
	- Do not explain your reasoning unless necessary
	- Return only the completed result
	
	`);
	}

	return final_output
}

export const taskExecution = async ({task, _revisedPlan}:{task: string, _revisedPlan: string}) => await llmTasks(`
	You are a task execution agent. 
	
	Your job is to complete the requested task using the provided plan.
	
	ORIGINAL TASK:
	${task}
	
	PLAN:
	${_revisedPlan}
	
	RULES:
	- Follow the steps carefully
	- Be concise
	- Do not explain your reasoning unless necessary
	- Return only the completed result
	
	`) 

export const runTask = async (
	task_id: string,
	LLM_DIRECT: boolean,
	verbose?: boolean
) => {

	if (verbose) logger.debug(`RunTask: task_id: ${task_id}, LLM_DIRECT: ${LLM_DIRECT}`);

	await setTask({
		id: task_id,
		status: { status: Status.RUNNING },
	});

	// currently latest appended
	const task = await getLatestPrompt({id: task_id, promptType: 'userRequestChain'});

	let output: string | undefined;
	let _plan: string | undefined;
	let _revisedPlan: string | undefined;
	let status: _Status = Status.FAILED; // assume failed

	try {
		if (LLM_DIRECT) output = await llmChat(`${task}`);
		
		else {
			_plan = await getPlan({task});

			const revisePlanResult: PlannerWorkerResultType = await revisePlan({
				task_id,
				task,
				plan: _plan,
			});

			_revisedPlan = revisePlanResult.steps.join();

			output = await taskExecution({task, _revisedPlan})
		}

		await appendToTransactionLog({
			_id: task_id,
			type: LLM_DIRECT ? TaskType.TASK_DIRECT : TaskType.TASK,
			newUserRequest: task,
			newLLMResponse: _plan,
		});

		status = Status.COMPLETED;
		
	} catch (e) {
		logger.error(`something went wrong in TaskWorker:RunTask: ${e}`);

		await appendToTransactionLog({
			_id: task_id,
			type: LLM_DIRECT ? TaskType.TASK_DIRECT : TaskType.TASK,
			newUserRequest: task,
			newLLMResponse: _plan,
		});
	}

	await setTask({
		id: task_id,
		status: { status },
		result: output,
	});

	return output;
};
