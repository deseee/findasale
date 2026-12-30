import React from 'react';

/** No weather service is connected to FindA.Sale, so this card shows no figures and points to the public forecast. */
const WeatherAlertCard: React.FC = () => (
  <div className="bg-gradient-to-br from-blue-50 to-blue-100 dark:from-blue-900/30 dark:to-blue-800/30 rounded-lg shadow-md dark:shadow-gray-900/50 p-6 border border-blue-200 dark:border-blue-700/50">
    <h3 className="text-lg font-semibold text-blue-900 dark:text-blue-200 mb-2">Weather</h3>
    <p className="text-sm text-blue-900 dark:text-blue-100 mb-4">
      No forecast is connected here. Before an outdoor sale, check the forecast for your sale&apos;s town.
    </p>
    <a
      href="https://www.weather.gov/"
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center min-h-[44px] text-sm font-semibold text-blue-800 dark:text-blue-200 underline"
    >
      Open the National Weather Service forecast
    </a>
  </div>
);

export default WeatherAlertCard;
