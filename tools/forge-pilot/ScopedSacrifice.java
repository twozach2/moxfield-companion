package companion.forgepilot;

import forge.game.card.CardCollectionView;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;

/** Override the native sacrifice decision only for an exact offered ability. */
interface ScopedSacrifice {
    boolean ownsPayment(SpellAbility ability);
    boolean awaitingPayment();
    CardCollectionView selectSacrifice(Player player, SpellAbility ability, String type, boolean effect, int count,
                                       CardCollectionView excluded);
}
