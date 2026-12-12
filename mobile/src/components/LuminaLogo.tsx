import { Image } from 'expo-image';
import React from 'react';
import { StyleSheet } from 'react-native';

interface Props {
  size?: number;
}

const LOGO_ASSET = require('../../assets/splash-icon.png');

export const LuminaLogo: React.FC<Props> = ({ size = 28 }) => {
  return (
    <Image
      source={LOGO_ASSET}
      style={[styles.logo, { width: size, height: size }]}
      contentFit="contain"
      accessibilityLabel="Lumina Photos logo"
    />
  );
};

const styles = StyleSheet.create({
  logo: {
    flexShrink: 0,
  },
});
