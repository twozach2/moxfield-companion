package companion.forgepilot;

import forge.card.ICardFace;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.WrappedAbility;

import java.util.function.Predicate;

/** Per-game execution logic. Return only a checked action, or null to defer. */
interface ComboLine {
    ComboPlan plan();

    /** Optional public-state guard for assembling a line that is no longer useful. */
    default boolean mayAssemble(ComboPilot pilot) {
        return true;
    }

    SpellAbility chooseAction(ComboPilot pilot);

    default ComboPilot.Kind actionKind(SpellAbility ability) {
        return ComboPilot.Kind.OFFER_ACTION;
    }

    default String chooseCardName(ComboPilot pilot, SpellAbility spell, Predicate<ICardFace> allowed) {
        return null;
    }

    /** Null leaves the native optional effect to stock Forge. */
    default Boolean confirmTrigger(ComboPilot pilot, WrappedAbility ability) { return null; }

    default Boolean confirmAction(ComboPilot pilot, SpellAbility ability) { return null; }

    /** Claim only a target choice this line owns; false means no legal choice. */
    default Boolean chooseTargets(ComboPilot pilot, SpellAbility ability) { return null; }
}
