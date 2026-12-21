package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.game.ability.AbilityKey;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.card.CounterEnumType;
import forge.game.cost.Cost;
import forge.game.cost.CostAdjustment;
import forge.game.cost.CostPartMana;
import forge.game.cost.CostPayLife;
import forge.game.cost.CostSacrifice;
import forge.game.event.GameEventCardChangeZone;
import forge.game.event.GameEventSpellResolved;
import forge.game.mana.ManaCostBeingPaid;
import forge.game.phase.PhaseType;
import forge.game.player.Player;
import forge.game.replacement.ReplacementType;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.trigger.Trigger;
import forge.game.trigger.TriggerType;
import forge.game.zone.ZoneType;

import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** A one-life sacrifice, all-opponent drain, counter-triggered replacement fodder, and one draw. */
final class SacDrainLine implements ComboLine, ScopedSacrifice {
    static final String VERSION = "sacrifice-drain-v12";
    private static final String SACRIFICE_TYPE = "Creature.Other";
    private static final int MAX_OFFERS_PER_TURN = 48;
    private static final Set<ReplacementType> UNSUPPORTED_REPLACEMENTS = Set.of(
            ReplacementType.PayLife, ReplacementType.GainLife, ReplacementType.Draw,
            ReplacementType.DrawCards, ReplacementType.CreateToken, ReplacementType.AddCounter);

    record Recipe(ComboPlan plan) {
        String outlet() { return plan.pieces().get(0).name(); }
        String engine() { return plan.pieces().get(1).name(); }
        String drain() { return plan.pieces().get(2).name(); }
    }

    private record Lives(Player player, int life) {}

    private static final class Cycle {
        final int activationId;
        final Card fodder;
        final long fodderTimestamp;
        final Card target;
        final Trigger drain;
        final Trigger engine;
        final int life;
        final int library;
        final List<Lives> opponents;
        boolean paymentChosen;
        boolean drew;
        boolean drained;
        boolean interrupted;
        final Set<Integer> created = new HashSet<>();

        Cycle(SpellAbility ability, Card fodder, Card target, Trigger drain, Trigger engine, Player player) {
            activationId = ability.getId();
            this.fodder = fodder;
            fodderTimestamp = fodder.getGameTimestamp();
            this.target = target;
            this.drain = drain;
            this.engine = engine;
            life = player.getLife();
            library = librarySize(player);
            opponents = player.getOpponents().stream().filter(p -> !p.hasLost() && p.getLife() > 0 && p.canLoseLife())
                    .map(p -> new Lives(p, p.getLife())).toList();
        }
    }

    private final Recipe recipe;
    private final Set<String> deployments = new HashSet<>();
    private ComboPilot observer;
    private Cycle pending;
    private PhaseType phase;
    private int turn = -1;
    private int offers;
    private boolean stopped;

    SacDrainLine(Recipe recipe) {
        this.recipe = recipe;
    }

    @Override public ComboPlan plan() { return recipe.plan(); }

    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() ? ComboPilot.Kind.SAC_DRAIN_DEPLOY : ComboPilot.Kind.SAC_DRAIN_OFFER;
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var player = pilot.getPlayer();
        var game = player.getGame();
        var phases = game.getPhaseHandler();
        if (turn != phases.getTurn()) {
            turn = phases.getTurn();
            offers = 0;
            stopped = false;
            pending = null;
            deployments.clear();
        }
        if (!pilot.isOwnMain() || (pending != null && phase != phases.getPhase())) {
            if (pending != null) stopped = true;
            pending = null;
            return null;
        }
        var stack = game.getStack();
        if (stack.isFrozen() || stack.hasSimultaneousStackEntries()) return null;
        if (!stack.isEmpty()) {
            if (pending != null) for (var entry : stack) {
                var ability = entry.getSpellAbility();
                if (!ownsPayment(ability) && !isTrigger(ability, pending.drain) && !expectedCounterTrigger(ability, player)) {
                    pending.interrupted = true;
                }
            }
            return null;
        }
        if (pending != null) {
            var last = pending;
            pending = null;
            boolean complete = last.drained && last.drew && player.getLife() == last.life
                    && librarySize(player) == last.library - 1
                    && tokenIds(player).stream().anyMatch(last.created::contains);
            if (complete) pilot.reportRecipe(plan().id(), ComboPilot.Kind.SAC_DRAIN_CYCLE_RESOLVED, recipe.engine());
            stopped = !complete || last.interrupted;
        }
        if (stopped || offers >= MAX_OFFERS_PER_TURN) return null;
        var board = ManaLoopPilot.battlefield(player);
        var outlet = board.get(recipe.outlet());
        var engine = board.get(recipe.engine());
        var drain = board.get(recipe.drain());
        if (outlet == null || engine == null || drain == null) return deploy(pilot, board);
        if (!hasResources(player)) return null;
        var counter = activation(outlet);
        var tokenTrigger = tokenTrigger(engine);
        var deathTrigger = drainTrigger(drain);
        if (counter == null || tokenTrigger == null || deathTrigger == null) return null;

        var ability = counter.copy(player);
        var target = targets(ability, player).stream().findFirst().orElse(null);
        if (target == null) return null;
        ability.resetTargets();
        ability.getTargets().add(target);
        if (!ability.isTargetNumberValid() || !ability.canPlay() || !ability.checkRestrictions(outlet, player)
                || !player.canPayLife(1, false, ability) || !quotedCost(ability, player)) return null;
        var fodder = player.getCardsIn(ZoneType.Battlefield).stream()
                .filter(card -> expendable(card, pilot) && card.getId() != outlet.getId()
                        && card.canBeSacrificedBy(ability, false))
                .min(Comparator.comparing((Card c) -> !c.isToken()).thenComparingInt(Card::getNetPower)
                        .thenComparingInt(Card::getId)).orElse(null);
        if (fodder == null) return null;

        if (observer == null) {
            observer = pilot;
            game.subscribeToEvents(this);
        }
        offers++;
        phase = phases.getPhase();
        pending = new Cycle(ability, fodder, target, deathTrigger, tokenTrigger, player);
        return ability;
    }

    @Override public boolean ownsPayment(SpellAbility ability) {
        return pending != null && ManaLoopEvidence.matches(ability, pending.activationId);
    }

    @Override public boolean awaitingPayment() {
        return pending != null && !pending.paymentChosen;
    }

    @Override public CardCollectionView selectSacrifice(Player player, SpellAbility ability, String type,
                                                         boolean effect, int count, CardCollectionView excluded) {
        var card = pending.fodder;
        if (!awaitingPayment() || effect || count != 1 || !SACRIFICE_TYPE.equals(type)
                || ability.getActivatingPlayer() != player || player != observer.getPlayer()
                || !expendable(card, observer) || card.getGameTimestamp() != pending.fodderTimestamp
                || excluded.contains(card) || !card.canBeSacrificedBy(ability, false)) return null;
        pending.paymentChosen = true;
        return new CardCollection(card);
    }

    @Subscribe public void onSpellResolved(GameEventSpellResolved event) {
        if (pending == null || !pending.paymentChosen || event.hasFizzled()) return;
        var player = observer.getPlayer();
        var resolving = player.getGame().getStack().getResolvingAbility();
        if (resolving == null || resolving.getId() != event.spell().getId()
                || resolving.getActivatingPlayer() != player || resolving.isCopied()) return;
        if (ownsPayment(resolving)) {
            pending.drew = librarySize(player) == pending.library - 1;
        } else if (isTrigger(resolving, pending.drain) && !pending.drained
                && matchesCard(resolving.getTriggeringObject(AbilityKey.Card), pending.fodder)
                && player.getLife() == pending.life
                && pending.opponents.stream().allMatch(p -> p.player().getLife() == p.life() - 1)) {
            pending.drained = true;
            observer.reportRecipe(plan().id(), ComboPilot.Kind.SAC_DRAIN_RESOLVED, recipe.drain());
        }
    }

    @Subscribe public void onTokenEntry(GameEventCardChangeZone event) {
        if (pending == null || !pending.drew || event.to() == null || event.to().zoneType() != ZoneType.Battlefield
                || !event.card().isToken()) return;
        var player = observer.getPlayer();
        var resolving = player.getGame().getStack().getResolvingAbility();
        if (player.getView().equals(event.card().getController()) && resolving != null && !resolving.isCopied()
                && isTrigger(resolving, pending.engine)
                && matchesCard(resolving.getTriggeringObject(AbilityKey.Card), pending.target)) {
            pending.created.add(event.card().getId());
        }
    }

    private boolean expectedCounterTrigger(SpellAbility ability, Player player) {
        if (!ability.isTrigger() || ability.getTrigger() == null || ability.getActivatingPlayer() != player || ability.isCopied()
                || !matchesCard(ability.getTriggeringObject(AbilityKey.Card), pending.target)) return false;
        if (isTrigger(ability, pending.engine)) return true;
        var otherEngine = tokenTrigger(ability.getHostCard());
        if (otherEngine != null && isTrigger(ability, otherEngine)) return true;
        // Auntie Ool's passive trigger loses life, not draws, for the selected opposing creature.
        var trigger = ability.getTrigger();
        var effect = trigger.getOverridingAbility();
        if (trigger.getMode() != TriggerType.CounterAddedOnce || !"M1M1".equals(trigger.getParam("CounterType"))
                || !unitEffect(effect, ApiType.Draw, "You", "NumCards") || !controllerCondition(effect, "Card.YouCtrl")) {
            return false;
        }
        var lose = effect.getSubAbility();
        return unitEffect(lose, ApiType.LoseLife, "TriggeredCardController", "LifeAmount")
                && controllerCondition(lose, "Card.YouDontCtrl") && lose.getSubAbility() == null;
    }

    private static boolean controllerCondition(SpellAbility ability, String card) {
        return "TriggeredCardLKICopy".equals(ability.getParam("ConditionDefined"))
                && card.equals(ability.getParam("ConditionPresent"));
    }

    private static boolean matchesCard(Object object, Card card) {
        return object instanceof Card c && c.getId() == card.getId();
    }

    private static boolean isTrigger(SpellAbility ability, Trigger expected) {
        return ability.isTrigger() && ability.getTrigger() != null && ability.getTrigger().getId() == expected.getId()
                && ability.getHostCard().getId() == expected.getHostCard().getId();
    }

    @Override public boolean mayAssemble(ComboPilot pilot) {
        return !stopped && hasResources(pilot.getPlayer());
    }

    private SpellAbility deploy(ComboPilot pilot, Map<String, Card> board) {
        var player = pilot.getPlayer();
        var hand = ManaLoopAssembly.hand(player);
        var outlet = board.getOrDefault(recipe.outlet(), hand.get(recipe.outlet()));
        var engine = board.getOrDefault(recipe.engine(), hand.get(recipe.engine()));
        var drain = board.getOrDefault(recipe.drain(), hand.get(recipe.drain()));
        if (outlet == null || engine == null || drain == null || !hasResources(player) || tokenTrigger(engine) == null
                || drainTrigger(drain) == null) return null;
        var counter = activation(outlet);
        if (counter == null || targets(counter.copy(player), player).isEmpty()
                || player.getCardsIn(ZoneType.Battlefield).stream().noneMatch(c -> expendable(c, pilot))) return null;
        for (String name : List.of(recipe.drain(), recipe.engine(), recipe.outlet())) {
            if (board.containsKey(name) || deployments.contains(name)) continue;
            var spell = pilot.castableFromHand(hand.get(name), null);
            if (spell == null || !spell.getPayCosts().isOnlyManaCost()) return null;
            deployments.add(name);
            return spell;
        }
        return null;
    }

    private static boolean expendable(Card card, ComboPilot pilot) {
        return card.isInZone(ZoneType.Battlefield) && card.getController() == pilot.getPlayer()
                && card.isCreature() && !card.isPhasedOut() && !card.isFaceDown()
                && !card.isCommander() && !pilot.isPlanPiece(card.getName());
    }

    private static List<Card> targets(SpellAbility ability, Player player) {
        return player.getOpponents().stream().filter(p -> !p.hasLost())
                .flatMap(p -> p.getCardsIn(ZoneType.Battlefield).stream()).filter(c -> c.getController().isOpponentOf(player)
                        && c.isCreature() && !c.isPhasedOut() && ability.canTarget(c)
                        && c.canReceiveCounters(CounterEnumType.M1M1, Map.of()))
                .sorted(Comparator.<Card>comparingInt(c -> c.getController().getLife() == 1 ? 1 : 0)
                        .thenComparing(Comparator.comparingInt(Card::getNetToughness).reversed())
                        .thenComparingInt(Card::getId)).toList();
    }

    static boolean hasResources(Player player) {
        return player.getLife() >= 2 && player.canGainLife() && player.canDraw() && librarySize(player) >= 2
                && player.getOpponents().stream().anyMatch(p -> !p.hasLost() && p.getLife() > 0 && p.canLoseLife()
                        && !p.cantLose() && !p.cantLoseForZeroOrLessLife())
                && player.getGame().getCardsIn(List.of(ZoneType.Battlefield, ZoneType.Command)).stream()
                .filter(c -> !c.isPhasedOut()).noneMatch(c -> c.getStaticAbilities().stream()
                        .anyMatch(a -> a.checkConditions(StaticAbilityMode.DisableTriggers))
                        || c.getReplacementEffects().stream().anyMatch(r -> !r.isSuppressed()
                        && (UNSUPPORTED_REPLACEMENTS.contains(r.getMode()) || (r.getMode() == ReplacementType.Moved
                        && r.getParamOrDefault("Destination", "").contains("Graveyard")))));
    }

    static SpellAbility activation(Card outlet) {
        var sa = ManaLoopPilot.find(outlet, ApiType.PutCounter);
        if (sa == null || !sa.usesTargeting() || !hasCost(sa.getPayCosts())
                || !"Creature".equals(sa.getParam("ValidTgts")) || !"0".equals(sa.getParam("TargetMin"))
                || !"1".equals(sa.getParam("TargetMax")) || !"M1M1".equals(sa.getParam("CounterType"))
                || !"1".equals(sa.getParam("CounterNum"))) return null;
        var draw = sa.getSubAbility();
        return unitEffect(draw, ApiType.Draw, "You", "NumCards") && draw.getSubAbility() == null ? sa : null;
    }

    static boolean hasCost(Cost cost) {
        var parts = cost.getCostParts().stream().filter(p -> !(p instanceof CostPartMana m) || !m.getMana().isZero()).toList();
        return parts.size() == 2
                && parts.stream().anyMatch(p -> p instanceof CostPayLife life && "1".equals(life.getAmount()))
                && parts.stream().anyMatch(p -> p instanceof CostSacrifice sac && "1".equals(sac.getAmount())
                && SACRIFICE_TYPE.equals(sac.getType()));
    }

    static boolean quotedCost(SpellAbility ability, Player player) {
        var cost = CostAdjustment.adjust(ability.getPayCosts(), ability, true);
        if (!hasCost(cost)) return false;
        var mana = new ManaCostBeingPaid(cost.getTotalMana());
        CostAdjustment.adjust(mana, ability, player, null, true, false);
        return mana.isPaid();
    }

    private static boolean unitEffect(SpellAbility sa, ApiType api, String defined, String amountKey) {
        return sa != null && sa.getApi() == api && !sa.usesTargeting() && defined.equals(sa.getParam("Defined"))
                && "1".equals(sa.getParam(amountKey));
    }

    static Trigger drainTrigger(Card card) {
        for (var t : card.getTriggers()) {
            var drain = t.getOverridingAbility();
            if (!t.isSuppressed() && t.getMode() == TriggerType.ChangesZone && !t.hasParam("OptionalDecider")
                    && "Battlefield".equals(t.getParam("Origin")) && "Graveyard".equals(t.getParam("Destination"))
                    && Set.of("Creature.YouCtrl", "Card.Self,Creature.Other+YouCtrl").contains(t.getParamOrDefault("ValidCard", ""))
                    && unitEffect(drain, ApiType.LoseLife, "Player.Opponent", "LifeAmount")
                    && unitEffect(drain.getSubAbility(), ApiType.GainLife, "You", "LifeAmount")
                    && drain.getSubAbility().getSubAbility() == null) return t;
        }
        return null;
    }

    private static Trigger tokenTrigger(Card card) {
        for (var t : card.getTriggers()) {
            var token = t.getOverridingAbility();
            if (!t.isSuppressed() && (t.getMode() == TriggerType.CounterAddedOnce && "You".equals(t.getParam("ValidSource"))
                    || t.getMode() == TriggerType.CounterAdded && !t.hasParam("ValidSource"))
                    && "Creature".equals(t.getParam("ValidCard")) && "M1M1".equals(t.getParam("CounterType"))
                    && token != null && token.getApi() == ApiType.Token && !token.usesTargeting()
                    && token.getSubAbility() == null && "You".equals(token.getParam("TokenOwner"))
                    && token.hasParam("TokenScript")
                    && ("1".equals(token.getParamOrDefault("TokenAmount", "1"))
                    || "TriggerCount$Amount".equals(card.getSVar(token.getParamOrDefault("TokenAmount", ""))))) return t;
        }
        return null;
    }

    private static int librarySize(Player player) {
        return player.getCardsIn(ZoneType.Library).size();
    }

    private static Set<Integer> tokenIds(Player player) {
        var ids = new HashSet<Integer>();
        for (var c : player.getCardsIn(ZoneType.Battlefield)) {
            if (c.isToken() && c.getController() == player && c.isCreature() && !c.isPhasedOut()) ids.add(c.getId());
        }
        return ids;
    }
}
