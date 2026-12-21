package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.card.mana.ManaCost;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.combat.Combat;
import forge.game.combat.CombatUtil;
import forge.game.player.Player;
import forge.game.event.GameEventSpellResolved;
import forge.game.spellability.AbilitySub;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.TriggerType;
import forge.game.zone.ZoneType;

import java.util.Comparator;
import java.util.List;

/** Keep the original on the stack and retarget only native copies of the declared spell. */
final class SpellCopyLine implements ComboLine {
    private final ComboPlan plan;
    private ComboPilot observer;
    private int turn = -1;
    private int spellId = -1;
    private int mageId = -1;
    private int originalId = -1;
    private int guidedCopy = -1;
    private int copies;
    private boolean castMage;
    private boolean stopped;
    private Card seed;

    SpellCopyLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }
    @Override public ComboPilot.Kind actionKind(SpellAbility ability) { return ComboPilot.Kind.NATIVE_OFFER; }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        var stack = game.getStack();
        if (turn != game.getPhaseHandler().getTurn()) {
            turn = game.getPhaseHandler().getTurn();
            spellId = mageId = originalId = guidedCopy = -1;
            copies = 0;
            castMage = stopped = false;
        }
        if (!pilot.isOwnMain() || stack.isFrozen() || stack.hasSimultaneousStackEntries() || stopped) return null;
        if (spellId >= 0) {
            if (!castMage && stack.size() == 1 && original(stack.peekAbility())) {
                var flash = pilot.castableFromHand(name(0));
                if (flash != null && flash.getHostCard().getId() == mageId && mageTrigger(flash.getHostCard())) {
                    castMage = true;
                    return flash;
                }
            }
            return null;
        }
        if (!stack.isEmpty()) return null;
        var hand = ManaLoopAssembly.hand(p);
        var spell = hand.get(name(1));
        var mage = hand.get(name(0));
        if (spell == null || mage == null || !mageTrigger(mage)) return null;
        var available = p.getCardsIn(ZoneType.Battlefield).stream()
                .filter(c -> c.getController() == p && !c.isPhasedOut() && !c.isFaceDown() && c.isCreature())
                .sorted(Comparator.comparingInt(Card::getId)).toList();
        if (available.isEmpty()) return null;
        seed = available.get(0);
        SpellAbility action = null;
        var card = spell.getSpells().stream().filter(SpellAbility::isBasicSpell).findFirst().orElse(null);
        if (card == null || !card.getPayCosts().isOnlyManaCost()) return null;
        switch (card.getApi()) {
            case CopyPermanent -> {
                if (!"Creature.YouCtrl".equals(card.getParam("ValidTgts")) || !"Haste".equals(card.getParam("AddKeywords"))
                        || card.getSubAbility() != null) return null;
                action = pilot.castableFromHand(spell, ApiType.CopyPermanent, seed);
            }
            case ChangeZone -> {
                if (!blink(card) || available.size() < 2) return null;
                action = pilot.castableWithTargets(spell, ApiType.ChangeZone, available.subList(0, 2));
            }
            case Charm -> {
                if (card.getAdditionalAbilityList("Choices") == null || card.getAdditionalAbilityList("Choices").stream()
                        .noneMatch(sa -> sa.getApi() == ApiType.CopyPermanent && "Creature.YouCtrl".equals(sa.getParam("ValidTgts")))) return null;
                action = pilot.castableWithTargets(spell, ApiType.Charm, List.of());
            }
            default -> { return null; }
        }
        // Price the two actions together before offering the starter. Forge still pays each
        // separately, so recheck the flash spell when the original is actually on the stack.
        if (action == null) return null;
        var combined = ManaCost.combine(action.getPayCosts().getTotalMana(), mage.getManaCost());
        var quote = action.copy(p);
        quote.setPayCosts(new forge.game.cost.Cost(combined, false));
        if (!pilot.canPay(quote)) return null;
        if (observer == null) {
            observer = pilot;
            game.subscribeToEvents(this);
        }
        spellId = spell.getId();
        mageId = mage.getId();
        originalId = action.getId();
        return action;
    }

    List<AbilitySub> chooseModes(ComboPilot pilot, SpellAbility ability, List<AbilitySub> choices, int min, int max) {
        if (!original(ability) || min != 1 || max < 1 || ability.getApi() != ApiType.Charm) return null;
        for (var choice : choices) {
            if (choice.getApi() != ApiType.CopyPermanent || !"Creature.YouCtrl".equals(choice.getParam("ValidTgts"))
                    || !choice.canTarget(seed)) continue;
            choice.resetTargets();
            choice.getTargets().add(seed);
            if (choice.isTargetNumberValid()) return new java.util.ArrayList<>(List.of(choice));
        }
        return null;
    }

    boolean splitLethalAttacks(ComboPilot pilot, Combat combat) {
        var p = pilot.getPlayer();
        if (!castMage || copies == 0 || p.getGame().getPhaseHandler().getTurn() != turn
                || combat.getAttackingPlayer() != p || p.getGame().getCardsIn(ZoneType.Battlefield).stream()
                .flatMap(c -> c.getStaticAbilities().stream()).anyMatch(a ->
                        a.checkConditions(forge.game.staticability.StaticAbilityMode.CantAttackUnless))) return false;
        var attackers = p.getCreaturesInPlay().stream().filter(c -> c.getController() == p && c.isToken()
                && !c.isPhasedOut() && c.getName().equals(name(0)) && c.getNetCombatDamage() > 0)
                .sorted(Comparator.comparingInt(Card::getId)).toList();
        var defenders = combat.getDefendingPlayers().stream().filter(o -> o.isOpponentOf(p) && !o.hasLost())
                .sorted(Comparator.comparingInt(Player::getId)).toList();
        if (attackers.isEmpty() || defenders.size() < 2) return false;
        var assignments = new java.util.LinkedHashMap<Card, Player>();
        for (var defender : defenders) {
            if (defender.cantLose() || defender.cantLoseForZeroOrLessLife() || !defender.canLoseLife()) return false;
            int damage = 0;
            for (var attacker : attackers) {
                if (assignments.containsKey(attacker) || !CombatUtil.canAttack(attacker, defender)
                        || defender.getCreaturesInPlay().stream().anyMatch(blocker -> CombatUtil.canBlock(attacker, blocker))) continue;
                assignments.put(attacker, defender);
                damage += attacker.getNetCombatDamage();
                if (damage >= defender.getLife()) break;
            }
            if (damage < defender.getLife()) return false;
        }
        assignments.forEach(combat::addAttacker);
        if (CombatUtil.validateAttackers(combat)) return true;
        combat.clearAttackers();
        return false;
    }

    boolean bindTrigger(ComboPilot pilot, SpellAbility ability) {
        if (!castMage || stopped || !ability.isTrigger() || ability.getApi() != ApiType.CopySpellAbility
                || !ability.getHostCard().getName().equals(name(0)) || !mageTrigger(ability.getHostCard())
                || (ability.getHostCard().getId() != mageId && !ability.getHostCard().isToken())) return false;
        var original = findOriginal(pilot);
        if (original == null || !ability.canTarget(original)) return false;
        ability.resetTargets();
        ability.getTargets().add(original);
        return ability.isTargetNumberValid();
    }

    void bindCopy(ComboPilot pilot, SpellAbility ability) {
        var p = pilot.getPlayer();
        var resolving = p.getGame().getStack().getResolvingAbility();
        if (!castMage || stopped || !ability.isCopied() || !ability.isMayChooseNewTargets()
                || !ability.getHostCard().getName().equals(name(1)) || resolving == null || !resolving.isTrigger()
                || resolving.getApi() != ApiType.CopySpellAbility || !resolving.getHostCard().getName().equals(name(0))
                || findOriginal(pilot) == null) return;
        var mage = resolving.getHostCard();
        var effect = ability.getApi() == ApiType.Charm ? ability.getSubAbility() : ability;
        if (effect == null || !effect.canTarget(mage)) return;
        var previous = effect.getTargets();
        effect.resetTargets();
        if (copies < (blink(effect) ? 3 : 12)) {
            effect.getTargets().add(mage);
            if (blink(effect)) {
                p.getCardsIn(ZoneType.Battlefield).stream().filter(c -> c.getId() == seed.getId()
                        && c != mage && c.getController() == p && effect.canTarget(c)).findFirst()
                        .ifPresent(c -> effect.getTargets().add(c));
            }
            if (effect.isTargetNumberValid()) {
                copies++;
                guidedCopy = ability.getId();
            } else effect.setTargets(previous);
        }
        // Once the bound is reached, retain the original spell's legal non-Mage targets.
        ability.setMayChooseNewTargets(false);
    }

    @Subscribe public void resolved(GameEventSpellResolved event) {
        var p = observer.getPlayer();
        var ability = p.getGame().getStack().getResolvingAbility();
        if (event.hasFizzled() || ability == null || ability.getActivatingPlayer() != p
                || ability.getId() != event.spell().getId() || !ManaLoopEvidence.matches(ability, guidedCopy)) return;
        if (ability.isCopied()) {
            observer.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, name(1));
        }
    }

    private SpellAbility findOriginal(ComboPilot pilot) {
        for (var entry : pilot.getPlayer().getGame().getStack()) {
            if (original(entry.getSpellAbility())) return entry.getSpellAbility();
        }
        return null;
    }
    private boolean original(SpellAbility ability) {
        return !ability.isCopied() && ability.getHostCard().getId() == spellId
                && ManaLoopEvidence.matches(ability, originalId);
    }
    private String name(int i) { return plan.pieces().get(i).name(); }

    private static boolean mageTrigger(Card c) {
        return c.getTriggers().stream().anyMatch(t -> {
            var effect = t.getOverridingAbility();
            return !t.isSuppressed() && t.getMode() == TriggerType.ChangesZone && "Card.Self".equals(t.getParam("ValidCard"))
                    && "Battlefield".equals(t.getParam("Destination")) && effect != null && effect.getApi() == ApiType.CopySpellAbility
                    && "Instant,Sorcery".equals(effect.getParam("ValidTgts")) && "True".equals(effect.getParam("MayChooseTarget"));
        });
    }
    private static boolean blink(SpellAbility ability) {
        var back = ability.getSubAbility();
        return ability.getApi() == ApiType.ChangeZone && "Battlefield".equals(ability.getParam("Origin"))
                && "Exile".equals(ability.getParam("Destination")) && "2".equals(ability.getParam("TargetMin"))
                && back != null && back.getApi() == ApiType.ChangeZone && "Battlefield".equals(back.getParam("Destination"));
    }
}
