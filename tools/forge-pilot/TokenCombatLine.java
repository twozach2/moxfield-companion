package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.event.GameEventSpellResolved;
import forge.game.phase.PhaseType;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;

import java.util.List;
import java.util.Set;

/** Copy the enchanted attacker once per combat, exerting a fresh copy rather than the original. */
final class TokenCombatLine implements ComboLine {
    private final ComboPlan plan;
    private final Set<Integer> tokenIds = new java.util.HashSet<>();
    private ComboPilot observer;
    private int turn = -1;
    private int offered = -1;
    private int originalId = -1;
    private int activations;
    private int lastOfferCombat;
    private int lastExertCombat;
    private int lastExertId = -1;
    private boolean deployedCreature, deployedAura;

    TokenCombatLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }
    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() ? ComboPilot.Kind.NATIVE_DEPLOY : ComboPilot.Kind.NATIVE_OFFER;
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        var phases = game.getPhaseHandler();
        if (turn != phases.getTurn()) {
            turn = phases.getTurn();
            offered = originalId = lastOfferCombat = lastExertCombat = -1;
            activations = 0;
            tokenIds.clear();
            deployedCreature = deployedAura = false;
        }
        var stack = game.getStack();
        if (phases.getPlayerTurn() != p || stack.isFrozen() || stack.hasSimultaneousStackEntries() || !stack.isEmpty()) return null;
        if (!pilot.isOwnMain() && phases.getPhase() != PhaseType.COMBAT_BEGIN) return null;
        var board = ManaLoopPilot.battlefield(p);
        var aura = board.get(name(1));
        var creature = aura == null ? board.get(name(0)) : aura.getEnchantingCard();
        if (aura == null || creature == null) {
            if (!pilot.isOwnMain()) return null;
            var hand = ManaLoopAssembly.hand(p);
            if (creature == null && !deployedCreature && hand.containsKey(name(0)) && hand.containsKey(name(1))) {
                var sa = pilot.castableFromHand(hand.get(name(0)), null);
                if (sa != null && sa.getPayCosts().isOnlyManaCost()) {
                    deployedCreature = true;
                    return sa;
                }
            }
            if (aura == null && creature != null && !deployedAura && hand.containsKey(name(1))) {
                var sa = pilot.castableFromHand(hand.get(name(1)), creature);
                if (sa != null && sa.getPayCosts().isOnlyManaCost()) {
                    deployedAura = true;
                    return sa;
                }
            }
            return null;
        }
        if (activations >= 8 || phases.getPhase() == PhaseType.MAIN2 || creature.isToken()
                || !creature.getName().equals(name(0)) || creature.getController() != p || !canExert(creature)) return null;
        int combat = phases.getNumCombat() + (phases.getPhase() == PhaseType.MAIN1 ? 1 : 0);
        if (lastOfferCombat == combat) return null;
        var original = ManaLoopPilot.find(creature, ApiType.CopyPermanent);
        if (!ManaLoopPilot.simple(original, ApiType.CopyPermanent, Set.of("Defined", "AddKeywords", "AtEOT"))
                || !"Self".equals(original.getParam("Defined")) || !"Haste".equals(original.getParam("AddKeywords"))
                || !"Exile".equals(original.getParam("AtEOT")) || original.usesTargeting()
                || !original.getPayCosts().hasTapCost() || original.getPayCosts().getCostParts().size() != 1) return null;
        var ability = original.copy(p);
        if (!ability.canPlay() || !ability.checkRestrictions(creature, p)) return null;
        if (observer == null) {
            observer = pilot;
            game.subscribeToEvents(this);
        }
        originalId = creature.getId();
        lastOfferCombat = combat;
        offered = ability.getId();
        activations++;
        return ability;
    }

    List<Card> exert(ComboPilot pilot, List<Card> legal, List<Card> stock) {
        if (originalId < 0 || turn != pilot.getPlayer().getGame().getPhaseHandler().getTurn()) return stock;
        int combat = pilot.getPlayer().getGame().getPhaseHandler().getNumCombat();
        if (combat == lastExertCombat) return stock;
        var copy = legal.stream().filter(c -> c.isToken() && c.getController() == pilot.getPlayer()
                && tokenIds.contains(c.getId()) && canExert(c)).findFirst().orElse(null);
        if (copy == null) return stock;
        var result = new java.util.ArrayList<>(stock);
        result.removeIf(c -> c.getId() == originalId || tokenIds.contains(c.getId()));
        result.add(copy);
        lastExertCombat = combat;
        lastExertId = copy.getId();
        return result;
    }

    @Subscribe public void resolved(GameEventSpellResolved event) {
        var p = observer.getPlayer();
        var game = p.getGame();
        var sa = game.getStack().getResolvingAbility();
        if (event.hasFizzled() || sa == null || sa.getId() != event.spell().getId() || sa.getActivatingPlayer() != p) return;
        if (ManaLoopEvidence.matches(sa, offered)) {
            p.getCreaturesInPlay().stream().filter(c -> c.isToken() && c.getController() == p && c.getTokenSpawningAbility() != null
                    && ManaLoopEvidence.matches(c.getTokenSpawningAbility(), offered) && canExert(c)).forEach(c -> tokenIds.add(c.getId()));
        } else if (sa.getHostCard().getId() == lastExertId && sa.getApi() == ApiType.UntapAll
                && game.getPhaseHandler().hasExtraPhaseAfter(PhaseType.COMBAT_END, PhaseType.COMBAT_BEGIN)) {
            observer.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED, name(0));
        }
    }

    private static boolean canExert(Card card) {
        return card.getStaticAbilities().stream().anyMatch(a -> !a.isSuppressed()
                && a.getMode().contains(StaticAbilityMode.OptionalAttackCost) && "Card.Self".equals(a.getParam("ValidCard"))
                && "Creature.Self+notExertedThisTurn".equals(a.getParam("IsPresent"))
                && a.getParamOrDefault("Cost", "").startsWith("Exert<1/")
                && a.hasParam("Trigger"));
    }
    private String name(int i) { return plan.pieces().get(i).name(); }
}
