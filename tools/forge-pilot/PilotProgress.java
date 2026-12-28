package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import com.google.gson.Gson;
import forge.game.Game;
import forge.game.event.GameEventPlayerPriority;
import forge.game.event.GameEventSpellAbilityCast;
import forge.game.event.GameEventSpellResolved;
import forge.game.event.GameEventTurnBegan;
import forge.game.event.GameEventTurnPhase;
import forge.game.phase.PhaseType;
import forge.game.zone.ZoneType;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/** Sample last public engine activity even if the game stops reaching priority. */
final class PilotProgress {
    private static final int MAX_ENGINE_EXITS = 16;
    private static final int MAX_VERIFIED_ACTIONS = 24;
    private static final int MAX_RECAST_REJECTIONS = 24;
    enum RecastRejectionKind {
        CAST_RESTRICTION, MISSING_ENGINE_PIECE, MISSING_PAYOFF, INACTIVE_ENGINE, UNSUPPORTED_FINISH,
        RECAST_NOT_FREE, RECAST_UNAVAILABLE, DRAW_UNAVAILABLE, DRAW_BUDGET_EXHAUSTED,
        NO_LETHAL_TABLE_TARGETS, SHOT_BUDGET_EXHAUSTED, INSUFFICIENT_TABLE_LIFE,
        UNAVAILABLE_ACCESS, UNPAYABLE_ACCESS, STOCK_ACTION_PREFERRED
    }
    private record StackAction(int turn, PhaseType phase, String kind, String card) {}
    record PilotAction(int turn, PhaseType phase, ComboPilot.Decision decision) {}
    record RecastRejection(int turn, PhaseType phase, String planId, RecastRejectionKind kind, String card) {}
    record SetupCheck(int turn, PhaseType phase, String planId, ComboSetup.Stage stage,
                      ComboSetup.Status status, String card) {}
    record EngineExit(int turn, PhaseType phase, String card, ZoneType to, String resolvingCard) {}
    private record Snapshot(int turn, PhaseType phase, String activePlayer, String priorityPlayer,
                            int stackEventsThisPhase, StackAction lastStackAction, PilotAction lastPilotAction,
                            List<RecastRejection> recastRejections, List<SetupCheck> setup, List<EngineExit> engineExits,
                            List<PilotAction> verifiedActions) {}

    private final Gson gson;
    private final Object output = new Object();
    private int turn;
    private PhaseType phase;
    private String activePlayer;
    private String priorityPlayer;
    private int stackEventsThisPhase;
    private StackAction lastStackAction;
    private PilotAction lastPilotAction;
    private ArrayList<RecastRejection> recastRejections;
    private ArrayDeque<EngineExit> engineExits;
    private ArrayDeque<PilotAction> verifiedActions;
    private final Map<String, EnumMap<ComboSetup.Stage, SetupCheck>> setup = new LinkedHashMap<>();
    private boolean changed;

    PilotProgress(Gson gson) {
        this.gson = gson;
    }

    void play(Game game, Runnable run) {
        game.subscribeToEvents(this);
        var reporter = Executors.newSingleThreadScheduledExecutor(r -> {
            var thread = new Thread(r, "pilot-progress");
            thread.setDaemon(true);
            return thread;
        });
        reporter.scheduleWithFixedDelay(this::publish, 1, 1, TimeUnit.SECONDS);
        try {
            run.run();
        } finally {
            reporter.shutdown();
            publish();
        }
    }

    @Subscribe public synchronized void onTurn(GameEventTurnBegan event) {
        turn = event.turnNumber();
        activePlayer = event.turnOwner().getName();
        phase = null;
        priorityPlayer = null;
        stackEventsThisPhase = 0;
        changed = true;
    }

    @Subscribe public synchronized void onPhase(GameEventTurnPhase event) {
        phase = event.phase();
        activePlayer = event.playerTurn().getName();
        priorityPlayer = null;
        stackEventsThisPhase = 0;
        changed = true;
    }

    @Subscribe public synchronized void onPriority(GameEventPlayerPriority event) {
        String next = event.priority().getName();
        if (!next.equals(priorityPlayer)) {
            priorityPlayer = next;
            changed = true;
        }
    }

    @Subscribe public void onCast(GameEventSpellAbilityCast event) {
        var ability = event.sa();
        var host = ability.getHostCard();
        if (host != null) stackAction(ability.isSpell() ? "cast" : "stacked", host.getName());
    }

    @Subscribe public void onResolved(GameEventSpellResolved event) {
        var host = event.spell().getHostCard();
        if (host != null) stackAction(event.hasFizzled() ? "fizzled" : "resolved", host.getName());
    }

    private synchronized void stackAction(String kind, String card) {
        stackEventsThisPhase++;
        lastStackAction = new StackAction(turn, phase, kind, card);
        changed = true;
    }

    synchronized void onDecision(ComboPilot.Decision decision) {
        lastPilotAction = new PilotAction(turn, phase, decision);
        changed = true;
        switch (decision.kind()) {
            case LOOP_DEPLOY_RESOLVED, LOOP_RECOVERY_RESOLVED, LOOP_RECOVERY_UPKEEP_RESOLVED, LOOP_PAYOFF_RESOLVED,
                 RECAST_CYCLE_RESOLVED, RECAST_PAYOFF_RESOLVED, PERSIST_CYCLE_RESOLVED, PERSIST_DAMAGE_RESOLVED,
                 PERSIST_LIBRARY_EMPTIED, PERSIST_FAILED_DRAW_AFTER_MILL, SAC_DRAIN_RESOLVED,
                 SAC_DRAIN_CYCLE_RESOLVED, NATIVE_PAYOFF_RESOLVED, PLAN_DRAW_FOUND -> {
                if (verifiedActions == null) verifiedActions = new ArrayDeque<>();
                // Keep the latest occurrence of each distinct milestone, not every loop iteration.
                verifiedActions.removeIf(action -> action.decision.equals(decision));
                if (verifiedActions.size() == MAX_VERIFIED_ACTIONS) verifiedActions.removeFirst();
                verifiedActions.addLast(lastPilotAction);
            }
            default -> { }
        }
    }

    synchronized List<PilotAction> verifiedActions() {
        return verifiedActions == null ? null : List.copyOf(verifiedActions);
    }

    synchronized void onRecastRejection(String planId, RecastRejectionKind kind, String card) {
        if (recastRejections == null) recastRejections = new ArrayList<>(MAX_RECAST_REJECTIONS);
        for (int i = recastRejections.size() - 1; i >= 0; i--) {
            var prior = recastRejections.get(i);
            if (prior.kind() != kind || !prior.planId().equals(planId) || !prior.card().equals(card)) continue;
            if (prior.turn() == turn && prior.phase() == phase) return;
            recastRejections.remove(i);
            break;
        }
        if (recastRejections.size() == MAX_RECAST_REJECTIONS) recastRejections.remove(0);
        recastRejections.add(new RecastRejection(turn, phase, planId, kind, card));
        changed = true;
    }

    synchronized List<RecastRejection> recastRejections() {
        return recastRejections == null ? null : List.copyOf(recastRejections);
    }

    synchronized void onSetup(String planId, ComboSetup.Stage stage, ComboSetup.Status status, String card) {
        var stages = setup.computeIfAbsent(planId, unused -> new EnumMap<>(ComboSetup.Stage.class));
        var previous = stages.get(stage);
        if (previous != null && previous.turn() == turn && previous.phase() == phase
                && previous.status() == status && Objects.equals(previous.card(), card)) return;
        stages.put(stage, new SetupCheck(turn, phase, planId, stage, status, card));
        changed = true;
    }

    synchronized List<SetupCheck> setupChecks() {
        if (setup.isEmpty()) return List.of();
        var result = new ArrayList<SetupCheck>();
        for (var stages : setup.values()) result.addAll(stages.values());
        return result;
    }

    synchronized void onEngineExit(String card, ZoneType destination, String resolvingCard) {
        var exit = new EngineExit(turn, phase, card, destination, resolvingCard);
        if (engineExits == null) engineExits = new ArrayDeque<>();
        else engineExits.remove(exit);
        if (engineExits.size() == MAX_ENGINE_EXITS) engineExits.removeFirst();
        engineExits.addLast(exit);
        changed = true;
    }

    synchronized List<EngineExit> engineExits() {
        return engineExits == null ? null : List.copyOf(engineExits);
    }

    private void publish() {
        synchronized (output) {
            var snapshot = takeSnapshot();
            if (snapshot != null) System.out.println("PILOT_PROGRESS " + gson.toJson(snapshot));
        }
    }

    private synchronized Snapshot takeSnapshot() {
        if (!changed) return null;
        changed = false;
        return new Snapshot(turn, phase, activePlayer, priorityPlayer, stackEventsThisPhase,
                lastStackAction, lastPilotAction, recastRejections(), setupChecks(), engineExits(), verifiedActions());
    }
}
