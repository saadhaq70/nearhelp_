

const { ChatMistralAI } = require('@langchain/mistralai');
const { ChatPromptTemplate, MessagesPlaceholder } = require('@langchain/core/prompts');
const { StringOutputParser } = require('@langchain/core/output_parsers');
const { RunnableWithMessageHistory } = require('@langchain/core/runnables');
const { InMemoryChatMessageHistory } = require('@langchain/core/chat_history'); // <-- Fixed import
const { getEmergencyLocation } = require('../utils/geocoding');

// Initialize LangChain Mistral AI client
const apiKey = process.env.MISTRAL_API_KEY;
if (!apiKey) throw new Error('MISTRAL_API_KEY is not configured.');

const llm = new ChatMistralAI({
    apiKey: apiKey,
    model: 'mistral-small-latest',
    temperature: 0.3,
    maxTokens: 1024,
});

// ─── UTILITIES ─────────────────────────────────────────────────────────

/**
 * Strips markdown formatting to ensure clean plain-text delivery.
 */
function stripMarkdown(text) {
    if (!text) return text;
    return text
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__(.+?)__/g, '$1')
        .replace(/\*(.+?)\*/g, '$1')
        .replace(/_(.+?)_/g, '$1')
        .replace(/`(.+?)`/g, '$1')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/\*+/g, '')
        .replace(/_+/g, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

/**
 * Standard chain executor that handles markdown stripping and logging
 */
const executeChain = async (chain, inputVariables, taskName) => {
    try {
        const response = await chain.invoke(inputVariables);
        console.log(`[aiService] ✅ ${taskName} generated successfully via LCEL`);
        return stripMarkdown(response);
    } catch (err) {
        console.error(`[aiService] ❌ LCEL Chain Error (${taskName}):`, err.message);
        throw new Error(`AI service unavailable: ${err.message}`);
    }
};

// ─── MEMORY SETUP (INTERNAL ONLY) ──────────────────────────────────────

// In-memory store for active emergency sessions
const chatSessionStore = {};

function getMessageHistory(sessionId) {
    if (!chatSessionStore[sessionId]) {
        // <-- Fixed class instantiation
        chatSessionStore[sessionId] = new InMemoryChatMessageHistory(); 
    }
    return chatSessionStore[sessionId];
}

/**
 * Conversational agent that remembers previous messages.
 * (Kept internal to avoid exporting unhandled methods)
 */
const chatWithEmergencyMemory = async (sessionId, userMessage) => {
    const prompt = ChatPromptTemplate.fromMessages([
        ["system", "You are an expert emergency assistant operating in India. Keep responses actionable, calm, and brief. Prioritize life-saving guidance."],
        new MessagesPlaceholder("history"),
        ["human", "{input}"]
    ]);

    const chain = prompt.pipe(llm).pipe(new StringOutputParser()).withRetry({
        stopAfterAttempt: 3,
        minTimeoutInMs: 1500
    });

    const chainWithHistory = new RunnableWithMessageHistory({
        runnable: chain,
        getMessageHistory: (id) => getMessageHistory(id),
        inputMessagesKey: "input",
        historyMessagesKey: "history",
    });

    try {
        const response = await chainWithHistory.invoke(
            { input: userMessage },
            { configurable: { sessionId } }
        );
        console.log(`[aiService] ✅ Contextual chat response generated for session: ${sessionId}`);
        return stripMarkdown(response);
    } catch (err) {
        console.error('[aiService] ❌ Memory Chat Error:', err.message);
        throw err;
    }
};

// ─── 1. DYNAMIC FIRST-RESPONSE GUIDANCE ────────────────────────────────

const generateFirstResponseGuidance = async (sosType, modalData, userProfile) => {
    const promptTemplate = ChatPromptTemplate.fromMessages([
        ["system", "You are an expert emergency assistant operating in India. Provide clear, actionable, and life-saving guidance."],
        ["human", `The system context is classified as a "{sosType}" alert.

User-Provided Crisis Context:
- Description of the situation: "{description}"
- Medical history/conditions: {healthConditions}
- Blood group: {bloodGroup}

Task:
Analyze the specific situation details. If low-severity, provide calm relief tips. If high-severity, immediately list life-saving emergency actions.
Provide relevant emergency dispatch numbers (like 108 for medical or 112).
CRITICAL: Format your response as a clear, readable numbered list. Do not write a single block of text.`]
    ]);

    const chain = promptTemplate.pipe(llm).pipe(new StringOutputParser()).withRetry();

    return executeChain(chain, {
        sosType,
        description: modalData?.description || 'Emergency situation',
        healthConditions: userProfile?.health_conditions || 'None registered',
        bloodGroup: userProfile?.blood_group || 'Not specified'
    }, "First-response guidance");
};

// ─── 2. DYNAMIC EMERGENCY CALL SCRIPT ──────────────────────────────────

const generateCallScript = async (sosType, modalData, userProfile, locationHint = '', lat = null, lng = null) => {
    let locationInfo = locationHint || 'Current location';
    
    if (lat && lng) {
        try {
            locationInfo = await getEmergencyLocation(lat, lng, locationHint);
        } catch (error) {
            console.warn('[aiService] ⚠️ Geocoding failed, using coordinates:', error.message);
            locationInfo = `${locationHint ? locationHint + ' ' : ''}(GPS: ${lat.toFixed(6)}, ${lng.toFixed(6)})`;
        }
    }

    let contextDetails = `Blood Group: ${userProfile?.blood_group || 'Unknown'}\nHealth Conditions: ${userProfile?.health_conditions || 'None reported'}\nLocation: ${locationInfo}`;
    if (sosType === 'Car Problem') {
        contextDetails += `\nVehicle: ${modalData?.make || ''} ${modalData?.model || ''}\nPlate Number: ${modalData?.plate || ''}`;
    }

    const promptTemplate = ChatPromptTemplate.fromMessages([
        ["system", "You are helping prepare an emergency call script for calling 112 in India. Write ONLY the exact script to be spoken."],
        ["human", `CALLER DETAILS:
Name: {callerName}
Emergency Type: {emergencyType}
Situation: {situation}

CONTEXT:
{contextDetails}

TASK: Write the EXACT words the caller should speak to the 112 emergency dispatcher. 
1. Write in FIRST PERSON. Start with: "Hello, this is {callerName}."
2. State the full location address explicitly.
3. State the caller's blood group explicitly.
4. Keep it to 4-6 complete sentences without commentary, stage directions, or preambles.`]
    ]);

    const chain = promptTemplate.pipe(llm).pipe(new StringOutputParser()).withRetry();

    return executeChain(chain, {
        callerName: userProfile?.name || 'an individual',
        emergencyType: sosType,
        situation: modalData?.description || 'Emergency situation',
        contextDetails: contextDetails
    }, "Call script");
};

// ─── 3. POST-RESOLUTION DEBRIEF ────────────────────────────────────────

const generateDebriefPrompt = async (sos) => {
    const durationMin = sos.resolved_at 
        ? Math.round((new Date(sos.resolved_at) - new Date(sos.created_at)) / 60000) 
        : 'a few';

    const promptTemplate = ChatPromptTemplate.fromMessages([
        ["system", "Act as a supportive coordinator checking in on someone after an emergency."],
        ["human", `An emergency situation of type "{sosType}" with the details "{description}" has just been successfully resolved after lasting {duration} minutes.

Generate a short, thoughtful decompression message checking in on their well-being based on what they just went through.`]
    ]);

    const chain = promptTemplate.pipe(llm).pipe(new StringOutputParser()).withRetry();

    return executeChain(chain, {
        sosType: sos.type,
        description: sos.modal_data?.description || 'medical distress',
        duration: durationMin
    }, "Debrief prompt");
};

// ─── 4. INCIDENT SUMMARY ───────────────────────────────────────────────

const generateResolutionSummary = async (sos) => {
    const duration = sos.response_time_seconds 
        ? `${Math.floor(sos.response_time_seconds / 60)}m ${sos.response_time_seconds % 60}s` 
        : 'Variable';

    const promptTemplate = ChatPromptTemplate.fromMessages([
        ["system", "Generate concise incident log summaries for emergency response records."],
        ["human", `Generate a concise summary log entry for this incident:
- Incident Type: {incidentType}
- Total Active Duration: {duration}
- Responders deployed: {responderCount}
- Log description: "{description}"`]
    ]);

    const chain = promptTemplate.pipe(llm).pipe(new StringOutputParser()).withRetry();

    return executeChain(chain, {
        incidentType: sos.type,
        duration: duration,
        responderCount: sos.responders?.length || 0,
        description: sos.modal_data?.description || 'No user input metadata available'
    }, "Resolution summary");
};

module.exports = {
    generateFirstResponseGuidance,
    generateCallScript,
    generateDebriefPrompt,
    generateResolutionSummary,
};