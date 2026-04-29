import { Card } from '../../../interfaces'
import Set from '../Legendary Collection'

const card: Card = {
	name: {
		en: "Potion"
	},

	illustrator: "Keiji Kinebuchi",
	rarity: "Common",
	category: "Trainer",
	set: Set,

	variants: [
		{
			type: "reverse",
			foil: "firework",
			thirdParty: {
				cardmarket: 274875,
				tcgplayer: 88332
			}
		},
		{
			type: "normal",
			thirdParty: {
				tcgplayer: 88332,
				cardmarket: 274875
			}
		}
	],

	retreat: 0
}

export default card
