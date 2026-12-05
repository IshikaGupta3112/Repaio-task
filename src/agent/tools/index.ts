import { getCustomerDetails, getOrderStatus } from './customer-tools.js';
import { searchKnowledgeBase } from './search-knowledge-base.js';
import { createSupportTicket, escalateToHuman } from './support-tools.js';
import type { AgentTool, ToolContext } from './tool.js';

export const ALL_TOOLS: AgentTool[] = [
  searchKnowledgeBase,
  getCustomerDetails,
  getOrderStatus,
  createSupportTicket,
  escalateToHuman,
];

// The tools offered to the model for this turn.
export function availableTools(ctx: ToolContext): AgentTool[] {
  return ALL_TOOLS.filter((tool) => tool.isAvailable(ctx));
}
